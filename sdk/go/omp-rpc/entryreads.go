package omprpc

import (
	"context"
	"encoding/json"
	"fmt"
)

// GetEntries sends "get_entries": the session's append-history, all of it, or
// with Since the entries strictly after that durable entry.
//
// The session's `entry_patch` records are not listed: an entry whose parent
// is a record, and a LeafID that names one, take the record's parent, also
// for a record an earlier Since read returned. The client does not apply the
// records, and must not: the server serves its live entries (selectRpcEntries
// in packages/coding-agent/src/modes/rpc/rpc-compat.ts slices
// SessionManager.getEntries), which already carry each record's fields.
// SessionManager.patchEntries sets them before it appends the record, and a
// load applies the records it reads (SessionManager's load calls
// applyEntryPatches). A record the server holds keeps its fields after a
// later rewrite-only pass replaced them in the entry, for example images a
// later pass dropped from an elided result: only the line a full rewrite
// writes loses them (withoutEntryPatches in
// packages/coding-agent/src/session/entry-patches.ts). Applying such a record
// again would bring the replaced values back.
//
// c.Commands.GetEntries returns the reply as the server sent it, records
// included.
func (c *Client) GetEntries(ctx context.Context, p GetEntriesCommand) (SessionEntries, error) {
	out, err := c.Commands.GetEntries(ctx, p)
	if err != nil {
		return out, err
	}
	c.entryPatchMu.Lock()
	defer c.entryPatchMu.Unlock()
	if p.Since == nil || c.entryRecordParents == nil {
		c.entryRecordParents = recordParents{}
	}
	out.Entries = entriesPastRecords(out.Entries, c.entryRecordParents)
	out.LeafID = pastRecords(out.LeafID, c.entryRecordParents)
	return out, nil
}

// GetTree sends "get_tree": the session tree and the current leaf id.
//
// The session's `entry_patch` records are not listed: the children of a
// record node take its place among its parent's children, with the record's
// parent as their entries' parent, and a LeafID that names a record names
// that parent. The client does not apply the records, and must not, for the
// reason GetEntries gives: the tree's entries are the server's live entries
// (SessionManager.getTree), which already carry each record's fields. The
// tree is read and written again once, however deep it nests.
//
// c.Commands.GetTree returns the reply as the server sent it, records
// included.
func (c *Client) GetTree(ctx context.Context) (SessionTree, error) {
	out, err := c.Commands.GetTree(ctx)
	if err != nil {
		return out, err
	}
	parents := recordParents{}
	tree, err := treePastRecords(out.Tree, parents)
	if err != nil {
		return out, fmt.Errorf("omprpc: get_tree result: %w", err)
	}
	out.Tree = tree
	out.LeafID = pastRecords(out.LeafID, parents)
	return out, nil
}

// SubagentTranscriptRead is a get_subagent_messages reply as
// Client.GetSubagentMessages returns it. The client applies the reply's
// patch and prune records within the reply, in journal order, and filters
// the patch records from Entries. Messages includes the server's withheld
// placeholders for projected replies.
type SubagentTranscriptRead struct {
	SubagentMessages
	// EntryPatches are the patches of this reply's `entry_patch` and
	// `tool_result_prune` records that name an entry not in this reply (one
	// an earlier call returned, or one no reply returned yet), in file
	// order, as ReplayedPatchesOf gives them: a prune as the patch that
	// blanks the result. A caller applies each to the last entry it holds
	// with its EntryID.
	EntryPatches []EntryPatch
	// RestoredEntries are entries an earlier call returned that hold their
	// values from before the records again, because an entry of this reply
	// has their id and takes those records: of the entries that share an id,
	// the records name the last in the file. Each is the map the earlier call
	// returned, set back in place; a caller that keeps copies puts each in
	// place of the last entry it holds with its id, before it adds this
	// reply's entries, and decodes its message again.
	RestoredEntries []map[string]json.RawMessage
	// UnrestoredEntryIDs are the ids of entries an earlier call returned that
	// still hold fields of records an entry of this reply with their id now
	// takes, because the client could not set them back (it does not hold
	// their values from before the records) and reading again from byte 0
	// would come back to this reply. Empty unless such an entry exists.
	UnrestoredEntryIDs []string
}

// returnedEntry is the last entry with one id GetSubagentMessages returned,
// when it can set that entry back: entry took the fields of records an
// earlier reply held for it, and sent is a copy of it as the server sent it,
// before the client set those fields (no record of its own reply named it,
// so the server set none). sent is the entry as a read of the whole
// transcript gives it once a later entry with its id takes the records.
type returnedEntry struct {
	entry map[string]json.RawMessage
	sent  map[string]json.RawMessage
}

// subagentRead is what GetSubagentMessages read of one transcript since its
// last read from the start: parents, each `entry_patch` record it hid, with
// its parent past records; records, the patches of every `entry_patch` and
// `tool_result_prune` record it read, by the id they name, in file order;
// returned, the id of each entry a reply returned, and for the last entry
// with the id how to set it back when a later entry with its id takes its
// records, nil when the client cannot (the server set the fields of a
// record on it, or no record named it before it arrived, so a later record
// reached it through the caller).
type subagentRead struct {
	parents  recordParents
	records  map[string][]EntryPatch
	returned map[string]*returnedEntry
}

// GetSubagentMessages sends "get_subagent_messages": the entries of a
// subagent transcript from FromByte. Pass the last reply's NextByte and
// ProjectionRevision to read on. Discard earlier pages when Reset is set.
//
// The server reads the transcript file in windows. The `entry_patch` and
// `tool_result_prune` records of this reply apply to its entries in journal
// order, as the server applies them (a prune after a patch leaves the prune
// notice, a patch after a prune its fields), with ApplySessionRecords, and
// the `entry_patch` records are not listed; an entry whose parent is a
// record takes the record's parent, also for a record an earlier call
// returned from the same session file since its last read from the start
// (FromByte 0, or Reset). For that the client keeps the id and parent of
// each record it hid, per session file. Messages are the messages of
// Entries, with the server's withheld placeholders. A patch or prune that
// names an entry not in this reply is listed in EntryPatches, in file order,
// a prune as the patch that blanks the result: a caller that holds the
// entries of earlier calls applies each patch, in order, to the last entry
// it holds with its EntryID when EntryAcceptsPatch holds, with
// SetPatchedFields, and decodes that entry's message again.
//
// The client keeps, per session file, the patches of every record it read
// since its last read from the start, by the id they name, so the entries
// come out as a read of the transcript up to NextByte gives them: of the
// entries that share an id, the records name the last in the file. A record
// can lie before the entry it names, and a window read can end between them:
// its patches are listed too, and set on that entry, before the records of
// the entry's own reply, when a reply returns it. When a reply returns an
// entry with the id of an entry an earlier call returned and records named
// that id before, the client sets those records' fields on the new entry,
// and sets the earlier entry back to its values from before the records, in
// place, listing it in RestoredEntries. It can do that only for an earlier
// entry whose records it set itself, records read in an earlier reply than
// the entry. Otherwise (the server set them, or the caller did from
// EntryPatches) it reads the transcript again from byte 0 and returns that
// read with Reset, so the caller drops what it read before; a server window
// holds every entry and record it read with their effects. When the read
// again would come back to this reply (the earlier entry and a record lie in
// one server window and the later entry in a later one, in a transcript
// longer than one window), it does not read again and lists the earlier
// entry's id in UnrestoredEntryIDs. A patch whose target never arrives stays
// listed. A read from the start (FromByte 0, or Reset) drops what the client
// kept for the file.
//
// c.Commands.GetSubagentMessages returns the reply as the server sent it.
func (c *Client) GetSubagentMessages(ctx context.Context, p GetSubagentMessagesCommand) (SubagentTranscriptRead, error) {
	reply, err := c.Commands.GetSubagentMessages(ctx, p)
	if err != nil {
		return SubagentTranscriptRead{SubagentMessages: reply}, err
	}
	c.entryPatchMu.Lock()
	if c.subagentRereadThrough == nil {
		c.subagentRereadThrough = map[string]int64{}
	}
	if reply.Reset {
		// The server read the transcript again from its start: offsets of
		// earlier reads no longer apply.
		delete(c.subagentRereadThrough, reply.SessionFile)
	}
	read, changed := c.takeSubagentWindow(reply)
	if len(read.UnrestoredEntryIDs) == 0 || reply.FromByte < c.subagentRereadThrough[reply.SessionFile] {
		c.entryPatchMu.Unlock()
		return withMessagesOf(read, changed)
	}
	c.subagentRereadThrough[reply.SessionFile] = reply.NextByte
	c.entryPatchMu.Unlock()
	file := reply.SessionFile
	again, err := c.Commands.GetSubagentMessages(ctx, GetSubagentMessagesCommand{SessionFile: &file, FromByte: Ptr[int64](0)})
	if err != nil {
		return SubagentTranscriptRead{SubagentMessages: again}, err
	}
	again.Reset = true
	c.entryPatchMu.Lock()
	read, changed = c.takeSubagentWindow(again)
	c.entryPatchMu.Unlock()
	return withMessagesOf(read, changed)
}

// takeSubagentWindow applies to reply's entries the records earlier replies
// of its session file read that name them, sets back the earlier entries
// those records leave, and keeps this reply's records and entries for the
// replies after it. It reports whether it set a field on an entry of reply.
// The caller holds entryPatchMu.
func (c *Client) takeSubagentWindow(reply SubagentMessages) (SubagentTranscriptRead, bool) {
	if c.subagentReads == nil {
		c.subagentReads = map[string]*subagentRead{}
	}
	state := c.subagentReads[reply.SessionFile]
	if state == nil || reply.FromByte == 0 || reply.Reset {
		state = &subagentRead{parents: recordParents{}, records: map[string][]EntryPatch{}, returned: map[string]*returnedEntry{}}
		c.subagentReads[reply.SessionFile] = state
	}
	// Of two entries of this reply with one id, the later is the one a
	// record names.
	targets := make(map[string]map[string]json.RawMessage, len(reply.Entries))
	var order []string
	for _, entry := range reply.Entries {
		if id, ok := targetIDOf(entry); ok {
			if _, seen := targets[id]; !seen {
				order = append(order, id)
			}
			targets[id] = entry
		}
	}
	var own []EntryPatch
	for _, entry := range reply.Entries {
		if !IsReplayedRecord(entry) {
			continue
		}
		recordPatches, _ := ReplayedPatchesOf(entry)
		own = append(own, recordPatches...)
	}
	named := make(map[string]bool, len(own))
	for _, patch := range own {
		named[patch.EntryID] = true
	}
	read := SubagentTranscriptRead{}
	sent := map[string]map[string]json.RawMessage{}
	changed := false
	for _, id := range order {
		earlier, ok := state.records[id]
		if !ok {
			continue
		}
		target := targets[id]
		if returned, wasReturned := state.returned[id]; wasReturned {
			// The records of earlier replies name this entry now, not the one
			// an earlier call returned.
			if returned == nil {
				read.UnrestoredEntryIDs = append(read.UnrestoredEntryIDs, id)
			} else {
				setBack(returned.entry, returned.sent)
				read.RestoredEntries = append(read.RestoredEntries, returned.entry)
			}
		}
		if !named[id] {
			sent[id] = cloneEntry(target)
		}
		for _, patch := range earlier {
			if EntryAcceptsPatch(target, patch) {
				SetPatchedFields(target, patch)
				changed = true
			}
		}
	}
	// This reply's own records lie after those: they set their fields again
	// over them.
	if ApplySessionRecords(reply.Entries, nil) {
		changed = true
	}
	for _, patch := range own {
		if _, ok := targets[patch.EntryID]; !ok {
			read.EntryPatches = append(read.EntryPatches, patch)
		}
		state.records[patch.EntryID] = append(state.records[patch.EntryID], patch)
	}
	reply.Entries = entriesPastRecords(reply.Entries, state.parents)
	for _, id := range order {
		target := targets[id]
		copied, ok := sent[id]
		if !ok {
			state.returned[id] = nil
			continue
		}
		if parent, has := target["parentId"]; has {
			copied["parentId"] = parent
		}
		state.returned[id] = &returnedEntry{entry: target, sent: copied}
	}
	read.SubagentMessages = reply
	return read, changed
}

// withMessagesOf returns read with its Messages rebuilt from its Entries when
// the client set a field on them: the message of each `message` entry and,
// for each withheld entry placeholder, the next withheld placeholder of the
// server's Messages.
func withMessagesOf(read SubagentTranscriptRead, changed bool) (SubagentTranscriptRead, error) {
	if !changed {
		return read, nil
	}
	var withheld []AgentMessage
	for _, message := range read.Messages {
		if isWithheldPlaceholder(message) {
			withheld = append(withheld, message)
		}
	}
	messages := make([]AgentMessage, 0, len(read.Messages))
	for _, entry := range read.Entries {
		switch kind, _ := rawString(entry["type"]); kind {
		case "message":
			var message AgentMessage
			if err := message.UnmarshalJSON(entry["message"]); err != nil {
				return read, fmt.Errorf("omprpc: get_subagent_messages result: %w", err)
			}
			messages = append(messages, message)
		case "custom_message":
			if customType, _ := rawString(entry["customType"]); customType == withheldEntryCustomType && len(withheld) > 0 {
				messages = append(messages, withheld[0])
				withheld = withheld[1:]
			}
		}
	}
	read.Messages = messages
	return read, nil
}

// withheldEntryCustomType is the customType of the placeholder a projected
// reply shows for a withheld entry.
const withheldEntryCustomType = "withheld_entry"

// isWithheldPlaceholder reports whether message is the placeholder of a
// withheld entry.
func isWithheldPlaceholder(message AgentMessage) bool {
	switch custom := message.Value.(type) {
	case CustomMessage:
		return custom.CustomType == withheldEntryCustomType
	case *CustomMessage:
		return custom != nil && custom.CustomType == withheldEntryCustomType
	}
	return false
}

// cloneEntry returns a copy of entry that shares no map with it (the values
// are raw JSON, which SetPatchedFields replaces and never writes into).
func cloneEntry(entry map[string]json.RawMessage) map[string]json.RawMessage {
	copied := make(map[string]json.RawMessage, len(entry))
	for key, value := range entry {
		copied[key] = value
	}
	return copied
}

// setBack makes entry hold sent's fields again, in place.
func setBack(entry, sent map[string]json.RawMessage) {
	for key := range entry {
		if _, ok := sent[key]; !ok {
			delete(entry, key)
		}
	}
	for key, value := range sent {
		entry[key] = value
	}
}
