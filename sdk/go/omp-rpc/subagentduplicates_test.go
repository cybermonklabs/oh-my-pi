package omprpc

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Two entries of a transcript can share an id. Of the entries that share an
// id, a record names the last in the file, so a read of the whole transcript
// sets the record's fields on the later entry and leaves the earlier one as
// written. Each row reads in replies as a caller following
// GetSubagentMessages's contract and compares with one reply of the whole
// transcript. If the client kept a record on the first entry with its id, the
// earlier entry would show the record and the later one would not.

// answeredEach runs call and answers its requests with data, one each, in
// order. It returns call's result and the FromByte of each request.
func answeredEach[T any](t *testing.T, s *fakeServer, data []string, call func() (T, error)) (T, []int64) {
	t.Helper()
	results := make(chan T, 1)
	failures := make(chan error, 1)
	go func() {
		value, err := call()
		if err != nil {
			failures <- err
			return
		}
		results <- value
	}()
	var froms []int64
	for _, answer := range data {
		request := s.recv()
		var from int64
		if raw, ok := request.fields["fromByte"]; ok {
			_ = json.Unmarshal(raw, &from)
		}
		froms = append(froms, from)
		s.respond(request, answer)
	}
	select {
	case value := <-results:
		return value, froms
	case err := <-failures:
		t.Fatal(err)
	case <-time.After(5 * time.Second):
		t.Fatal("no result")
	}
	var zero T
	return zero, froms
}

// subagentCaller holds what a caller of GetSubagentMessages holds.
type subagentCaller struct {
	held []map[string]json.RawMessage
	next int64
}

// take does with read what GetSubagentMessages's contract says a caller does.
func (k *subagentCaller) take(read SubagentTranscriptRead) {
	if read.Reset {
		k.held = nil
	}
	for _, restored := range read.RestoredEntries {
		id, _ := rawString(restored["id"])
		for index := len(k.held) - 1; index >= 0; index-- {
			if held, _ := rawString(k.held[index]["id"]); held == id {
				k.held[index] = restored
				break
			}
		}
	}
	for _, patch := range read.EntryPatches {
		for index := len(k.held) - 1; index >= 0; index-- {
			if id, _ := rawString(k.held[index]["id"]); id == patch.EntryID {
				if EntryAcceptsPatch(k.held[index], patch) {
					SetPatchedFields(k.held[index], patch)
				}
				break
			}
		}
	}
	k.held = append(k.held, read.Entries...)
	k.next = read.NextByte
}

// toolResultTexts are the texts of the tool results among entries, in order.
func toolResultTexts(t *testing.T, entries []map[string]json.RawMessage) []string {
	t.Helper()
	var texts []string
	for _, entry := range entries {
		if kind, _ := rawString(entry["type"]); kind != "message" {
			continue
		}
		var message struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		if err := json.Unmarshal(entry["message"], &message); err != nil {
			t.Fatal(err)
		}
		if message.Role != "toolResult" {
			continue
		}
		var content []struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal(message.Content, &content); err != nil {
			t.Fatal(err)
		}
		if len(content) > 0 {
			texts = append(texts, content[0].Text)
		}
	}
	return texts
}

func textResult(id, text string) string {
	return toolResultEntry(id, "u1", fmt.Sprintf(`[{"type":"text","text":%q}]`, text))
}

func TestGetSubagentMessagesMovesAHeldRecordToALaterEntryWithItsID(t *testing.T) {
	c, s := startFake(t, readyV1, nil)
	rows := []string{userEntry("u1", "", "go"), pruneEntry("x1", "u1", "t1"), textResult("t1", "first output"), textResult("t1", "second output")}
	caller := &subagentCaller{}
	var replies []SubagentTranscriptRead
	for index, window := range [][]string{rows[:2], rows[2:3], rows[3:]} {
		from := caller.next
		read, _ := answeredEach(t, s, []string{subagentReply(t, "/s.jsonl", 100*index, 100*(index+1), window...)}, func() (SubagentTranscriptRead, error) {
			return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/s.jsonl"), FromByte: &from})
		})
		replies = append(replies, read)
		caller.take(read)
	}
	// Control: the same transcript in one reply.
	whole := answered(t, s, subagentReply(t, "/whole.jsonl", 0, 300, rows...), func() (SubagentTranscriptRead, error) {
		return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/whole.jsonl")})
	})
	if got, want := toolResultTexts(t, whole.Entries), []string{"first output", pruneNotice}; !reflect.DeepEqual(got, want) {
		t.Fatalf("whole read %q, want %q", got, want)
	}
	if got, want := toolResultTexts(t, caller.held), toolResultTexts(t, whole.Entries); !reflect.DeepEqual(got, want) {
		t.Fatalf("paged read %q, whole read %q", got, want)
	}
	for index, read := range replies {
		if read.Reset {
			t.Fatalf("reply %d reset", index)
		}
	}
	// Set back in place: the map the second reply returned.
	if got := toolResultTexts(t, replies[1].Entries); !reflect.DeepEqual(got, []string{"first output"}) {
		t.Fatalf("second reply's entry now %q", got)
	}
	if len(replies[2].RestoredEntries) != 1 || reflect.ValueOf(replies[2].RestoredEntries[0]).Pointer() != reflect.ValueOf(replies[1].Entries[0]).Pointer() {
		t.Fatalf("restored %v", replies[2].RestoredEntries)
	}
}

func TestGetSubagentMessagesReadsAgainWhenItCannotSetAnEntryBack(t *testing.T) {
	rows := []string{userEntry("u1", "", "go"), textResult("t1", "first output"), pruneEntry("x1", "u1", "t1"), textResult("t1", "second output")}
	for _, shape := range []struct {
		name    string
		windows [][]string
	}{
		{"record in the earlier entry's reply", [][]string{rows[:3], rows[3:]}},
		{"record in a reply between them", [][]string{rows[:2], rows[2:3], rows[3:]}},
	} {
		t.Run(shape.name, func(t *testing.T) {
			c, s := startFake(t, readyV1, nil)
			caller := &subagentCaller{}
			var last SubagentTranscriptRead
			var froms []int64
			for index, window := range shape.windows {
				data := []string{subagentReply(t, "/s.jsonl", 100*index, 100*(index+1), window...)}
				if index == len(shape.windows)-1 {
					// The client reads again from byte 0: the whole transcript.
					data = append(data, subagentReply(t, "/s.jsonl", 0, 100*len(shape.windows), rows...))
				}
				from := caller.next
				last, froms = answeredEach(t, s, data, func() (SubagentTranscriptRead, error) {
					return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/s.jsonl"), FromByte: &from})
				})
				caller.take(last)
			}
			whole := answered(t, s, subagentReply(t, "/whole.jsonl", 0, 300, rows...), func() (SubagentTranscriptRead, error) {
				return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/whole.jsonl")})
			})
			if got, want := toolResultTexts(t, whole.Entries), []string{"first output", pruneNotice}; !reflect.DeepEqual(got, want) {
				t.Fatalf("whole read %q, want %q", got, want)
			}
			if got, want := toolResultTexts(t, caller.held), toolResultTexts(t, whole.Entries); !reflect.DeepEqual(got, want) {
				t.Fatalf("paged read %q, whole read %q", got, want)
			}
			if !last.Reset || last.FromByte != 0 {
				t.Fatalf("last reply reset %v from %d", last.Reset, last.FromByte)
			}
			if want := []int64{int64(100 * (len(shape.windows) - 1)), 0}; !reflect.DeepEqual(froms, want) {
				t.Fatalf("last call asked from %v, want %v", froms, want)
			}
		})
	}
}

func TestGetSubagentMessagesListsAnEntryReadingAgainCannotSetBack(t *testing.T) {
	// A transcript longer than one server window: from byte 0 the window ends
	// after the prune, so a read again reaches the same two replies.
	c, s := startFake(t, readyV1, nil)
	head := subagentReply(t, "/s.jsonl", 0, 100, userEntry("u1", "", "go"), textResult("t1", "first output"), pruneEntry("x1", "u1", "t1"))
	tail := subagentReply(t, "/s.jsonl", 100, 200, textResult("t1", "second output"))
	caller := &subagentCaller{}
	var replies []SubagentTranscriptRead
	var asked []int64
	for _, data := range [][]string{{head}, {tail, head}, {tail}} {
		from := caller.next
		read, froms := answeredEach(t, s, data, func() (SubagentTranscriptRead, error) {
			return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/s.jsonl"), FromByte: &from})
		})
		asked = append(asked, froms...)
		replies = append(replies, read)
		caller.take(read)
	}
	if got := []bool{replies[0].Reset, replies[1].Reset, replies[2].Reset}; !reflect.DeepEqual(got, []bool{false, true, false}) {
		t.Fatalf("resets %v", got)
	}
	if !reflect.DeepEqual(asked, []int64{0, 100, 0, 100}) {
		t.Fatalf("asked from %v", asked)
	}
	if got := toolResultTexts(t, replies[2].Entries); !reflect.DeepEqual(got, []string{pruneNotice}) {
		t.Fatalf("third reply %q", got)
	}
	if !reflect.DeepEqual(replies[2].UnrestoredEntryIDs, []string{"t1"}) {
		t.Fatalf("unrestored %v", replies[2].UnrestoredEntryIDs)
	}
}

// A current server sets projectionRevision on every reply. Messages must
// follow the entries the client patched there too.
func TestGetSubagentMessagesRebuildsMessagesOfAProjectedReply(t *testing.T) {
	c, s := startFake(t, readyV1, nil)
	projected := func(reply string) string {
		return strings.Replace(reply, `"reset":false`, `"reset":false,"projectionRevision":""`, 1)
	}
	read := func(fromByte *int64, data string) SubagentTranscriptRead {
		return answered(t, s, data, func() (SubagentTranscriptRead, error) {
			return c.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{SessionFile: Ptr("/s.jsonl"), FromByte: fromByte})
		})
	}
	read(Ptr[int64](0), projected(subagentReply(t, "/s.jsonl", 0, 100, userEntry("u1", "", "go"), pruneEntry("x1", "u1", "t1"))))
	second := read(Ptr[int64](100), projected(subagentReply(t, "/s.jsonl", 100, 200, toolResultEntry("t1", "x1", heavyContent))))
	// The role of each message, and the text of each tool result.
	shown := func(read SubagentTranscriptRead) []string {
		var rows []string
		for _, message := range read.Messages {
			raw, err := message.MarshalJSON()
			if err != nil {
				t.Fatal(err)
			}
			var row struct {
				Role    string `json:"role"`
				Content json.RawMessage
			}
			if err := json.Unmarshal(raw, &row); err != nil {
				t.Fatal(err)
			}
			if row.Role == "toolResult" {
				texts := toolResultTexts(t, []map[string]json.RawMessage{{"type": json.RawMessage(`"message"`), "message": raw}})
				rows = append(rows, row.Role+": "+strings.Join(texts, ""))
			} else {
				rows = append(rows, row.Role)
			}
		}
		return rows
	}
	if got := toolResultTexts(t, second.Entries); !reflect.DeepEqual(got, []string{pruneNotice}) {
		t.Fatalf("entries %q", got)
	}
	if got, want := shown(second), []string{"toolResult: " + pruneNotice}; !reflect.DeepEqual(got, want) {
		t.Fatalf("messages %q, want %q", got, want)
	}
	// Control: a withheld placeholder of a projected reply stays among its
	// messages, in its place.
	placeholder := `{"type":"custom_message","id":"w1","parentId":"u1","timestamp":"t","customType":"withheld_entry","content":"Entry w1 withheld.","display":true}`
	withheld := projected(subagentReply(t, "/s.jsonl", 200, 300, placeholder, toolResultEntry("t2", "w1", heavyContent), pruneEntry("x2", "t2", "t2")))
	withheld = strings.Replace(withheld, `"messages":[`, `"messages":[{"role":"custom","customType":"withheld_entry","content":"Entry w1 withheld.","display":true,"timestamp":4},`, 1)
	if got, want := shown(read(Ptr[int64](200), withheld)), []string{"custom", "toolResult: " + pruneNotice}; !reflect.DeepEqual(got, want) {
		t.Fatalf("messages %q, want %q", got, want)
	}
}
