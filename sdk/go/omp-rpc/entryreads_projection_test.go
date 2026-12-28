package omprpc

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestProjectedSubagentResetKeepsWithheldMessageBesideVisiblePatch(t *testing.T) {
	client, server := startFake(t, readyV1, nil)
	go func() {
		request := server.recv()
		if request.str("type") != "get_subagent_messages" || request.str("projectionRevision") != "old" {
			t.Errorf("unexpected page request %s", request.raw)
		}
		server.respond(request, strings.ReplaceAll(`{
			"sessionFile":"child.jsonl","fromByte":0,"nextByte":20,"reset":true,"projectionRevision":"new",
			"entries":[
				{"type":"custom_message","id":"held","customType":"withheld_entry","content":"held is withheld","display":true,"timestamp":"t"},
				{"type":"message","id":"visible","parentId":"held","message":{"role":"user","content":"visible patched","timestamp":2}},
				{"type":"custom","id":"patch","customType":"entry_patch","data":{"patches":[{"entryId":"visible","message":{"content":"visible patched"}}]}}
			],
			"messages":[
				{"role":"custom","customType":"withheld_entry","content":"held is withheld","display":true,"timestamp":1},
				{"role":"user","content":"visible patched","timestamp":2}
			]
		}`, "\n", ""))
	}()
	file, revision, from := "child.jsonl", "old", int64(10)
	read, err := client.GetSubagentMessages(context.Background(), GetSubagentMessagesCommand{
		SessionFile: &file, FromByte: &from, ProjectionRevision: &revision,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !read.Reset || read.ProjectionRevision == nil || *read.ProjectionRevision != "new" || len(read.Entries) != 2 {
		t.Fatalf("unexpected reset response %+v", read)
	}
	messages, err := json.Marshal(read.Messages)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(messages), "visible patched") {
		t.Fatalf("visible neighbor missing: %s", messages)
	}
	if !strings.Contains(string(messages), "withheld_entry") {
		t.Fatalf("server's withheld placeholder was lost while applying the visible patch: %s", messages)
	}
}
