# curses.zsh: run by obash as `zsh -f` (probe_b4.py, scratch branch, INFRA-8609). Draws one row of
# $TP_ROWS per screen line, then `zcurses input` writes the screen and waits for a key.
# A USR1 trap marks its start and end in $TP_MARK and sleeps $TP_TRAP_SLEEP seconds between them.
zmodload zsh/curses || { print -u2 -r -- "no zsh/curses"; exit 3 }
trap 'print -r -- start >>| $TP_MARK; sleep $TP_TRAP_SLEEP; print -r -- end >>| $TP_MARK' USR1
zcurses init
integer i=0
while IFS= read -r line; do
  zcurses move stdscr $i 0
  zcurses string stdscr "$line"
  (( i++ ))
done < $TP_ROWS
print -r -- "drawn $i" >>| $TP_MARK
zcurses input stdscr key
zcurses end
print -r -- "done key=$key" >>| $TP_MARK
