#!/bin/bash
# cases.sh TREE webkit|tern FOLDER: native-dl.ts in omp's TREE. FOLDER/cases.log gets its output, FOLDER/exit its status.
cd "$1/packages/coding-agent" || exit
echo "$2: TERN_PANE=${TERN_PANE-unset}, TERN_PANE_SOCKET is ${TERN_PANE_SOCKET:+set}" > "$3/cases.log"
bun native-dl.ts "$2" "$3/cases" >> "$3/cases.log" 2>&1
status=$?
[ "$2" = tern ] || cat "$3/cases.log"
echo "$status" > "$3/exit"
