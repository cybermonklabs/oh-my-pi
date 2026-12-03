# Round 7 triage results (integrator's record)

## startup (R7Startup, served by gemini-4-neon fallback): rows c88f1cd5 on legion/LINUX-2309-v7-rows-startup; ctl 4fabae27
- head Job r7startup-2 (wnpkv, --check types 0); base Job r7startup-ctl-1 (mxxbg).
| 1 | R7-startup:213 | fail: outsideItsList ["mock/route-b"] | pass | REGRESSION | task subagent consult, runSubprocess with preparedSession.fork |
| 2 | R7-startup:115 | fail: first prompt to gpt-4o-mini (C), want gpt-6.2-sol (B) | pass | REGRESSION | main session, createAgentSession |
| 4a | R7-startup:154 | fail: afterSwitch [gpt-4o-mini] want [sol] | fail (no model-candidates record, no run-start cooldown routing) | NEW-API | main session, switchSession |
| 4b | R7-startup:171 | fail: sent to C [gpt-4o-mini] | pass (never sends to C) | REGRESSION | main session, switchSession |
| 5 | R7-startup:185 | fail: afterSwitch [] want [sol] | fail (no candidate records; base also drops @cerebras pin) | NEW-API | main session, switchSession |
| 6 | R7-startup:132 | fail: SessionModelRestoreError at sdk.ts:3456 | pass | REGRESSION | main session headless resume, createAgentSession |

## stops (R7Stops, Claude Opus 5.5): rows e01824a1 on legion/LINUX-2309-v7-rows-stops; ctl 704289ad
- head r7stops-2 (lg6hf) 1 pass 5 fail, types 0; base r7stops-ctl-2 (mfrtb) 5 pass 1 fail.
| 18 | R7-stops:140 | fail: resources_discover handler timed out after 30000ms | pass (0.7 s) | REGRESSION | extension, startup of print/RPC hosts (initializeExtensions) |
| 19a | R7-stops:180 | fail: promise rejects with the other prompt's model_cooldown stop though its own turn reached Sol | fail: sendMessage returns undefined | NEW-API (sendMessage promise) | extension, pi.sendMessage triggerTurn |
| 19b | R7-stops:193 | fail: host reports extension_send failure for an answered turn | pass | REGRESSION | print/RPC host reportSendError |
| 20 | R7-stops:203 | fail: ['start','terminal end'] before the aside's run, which then reaches Sol | pass | REGRESSION | main session, sendCustomMessage aside triggerTurn + prompt; agent_end.isTerminal |
| E15a | R7-stops:250 | fail: prints earlier reply, exit 0 after blocked prompt + /note | pass | REGRESSION | print host runPrintMode |
| E15b | R7-stops:290 | pass | pass | NOT REPRODUCED (second input that runs) | print host |
- note: finding 19 also hits a triggerTurn aside's own send (r7stops-1, mtq7j, first rows 94aab773).

## runs (R7Runs, gemini-4-neon fallback): rows ff93f1f5 on legion/LINUX-2309-v7-rows-runs; ctl ca69f260
- head r7runs-3 (fxnh6, types 0); base r7runs-ctl3 (6zwdf).
| 7 | R7-runs:77 | fail: implementation requests to gpt-6.2-sol (planner), notice said Opus | pass | REGRESSION | main session, plan-yolo via xd://propose |
| 8 | R7-runs:136 | fail: 15,180-token request to Sonnet's 4,000 window | pass | REGRESSION | main session, contextPromotion mid-run |
| 14 | R7-runs:176 (main), :212 (task) | fail: receipt isFallback false, no fallback success | fail: same (base attributes B's answer to C, isFallback false) | PRE-EXISTING | main session setModel mid-run; task subagent receipt |

## sola (R7SolA, gemini-4-neon fallback): rows 418d9266 on legion/LINUX-2309-v7-rows-sola; ctl 653e7736
- head r7sola-1 (6x6pd, types 0); base r7sola-ctl1 (4wcm9).
| S1a | R7-sola:216 | fail: child exit 1, every model cooling on opus | fail: base parent sent to opus (no candidate list / cooldown avoidance for --model A,B) | NEW-API | task subagent of main session, task tool -> runSubprocess |
| S1b | R7-sola:228 (keyless A) | fail: child "No API key found for anthropic" | pass | REGRESSION | same |
| S1c | R7-sola:240 (usage-spent A) | fail: child exit 1, usage cooldown on opus | pass | REGRESSION | same |
| S3a | R7-sola:255 (Sol -> DeepSeek) | fail: hashline edit schema sent to DeepSeek | pass | REGRESSION | main session tools, createAgentSession edit.mode hashline |
| S3b | R7-sola:279 (DeepSeek -> Sol) | fail: replace schema sent to Sol | pass | REGRESSION | same |
| S5 | R7-sola:305 | fail: turn 2 to deepseek-v4-pro above low cap | pass | REGRESSION | SDK held list, createAgentSession |

## solb (R7SolB, gemini-4-neon fallback): rows fe0e48a7 on legion/LINUX-2309-v7-rows-solb; ctl 7de89915
- head r7solb-2 (vbwhq, types 0); base r7solb-ctl-2 (nxm74).
| S2a | R7-solb:178 | fail: steer prompt gets no prompt_result, session never settles | fail: no route stop at base (both completed on Sol) | NEW-API | main session via RPC host, prompt streamingBehavior steer |
| S2b | R7-solb:197 (outcome) | fail: steerAnswered false, sessionSettled false | pass | REGRESSION | same |
| S4 | R7-solb:210 | fail: 2,706-token advisor request to opus-4-5's 1,000 window | pass | REGRESSION | advisor of main session, context promotion |
| S6a | R7-solb:243 | fail: Opus served for requested Sol, isFallback false | fail: no requestedModel / idle routing at base | NEW-API | main session servingModel; task receipt |
| S6b | R7-solb:263 (outcome) | fail: served opus, isFallback false | pass (served Sol, the chosen model) | REGRESSION | same |

## boundary (R7Boundary, gemini-4-neon fallback): rows cc29b540 on legion/LINUX-2309-v7-rows-boundary; ctl 75a54f7b
- head r7boundary-2 (rsnlq, types 0); base r7boundary-ctl2 (xqrcf).
| 3 | R7-boundary:160 | fail: second GLM request carries no `only` allowlist | fail: same (allowlist dropped at refresh; formatModelStringWithRouting unchanged) | PRE-EXISTING | main session, discovery rebind |
| 9 | R7-boundary:191 | fail: run's 2nd call to @google-ai-studio, want @google-vertex | fail: same outcome, but base has no fixed run route (every mid-run write switched) | NEW-API (run.model / refitModel) | SDK caller, Agent.setModelResolver |
| 15a | R7-boundary:232 | fail: ACP got no config_option_update | pass | REGRESSION | ACP host setSessionConfigOption |
| 15b | R7-boundary:280 | fail: no model_changed while streaming | pass | REGRESSION | main session setModel + subscribe |
| 17 | R7-boundary:310 | fail: image described for gpt-4o-mini though gpt-4o serves | pass | REGRESSION | main session prompt with images |

## side (R7Side, gemini-4-neon fallback): rows a6081082 on legion/LINUX-2309-v7-rows-side; ctl c70d7f7b
- head r7side-3 (4bbxs, types 0); base r7side-ctl-3 (2dtnz). Rows 10 :238, 11 :297, 12 :331/:362, 13 :391 (keyless/cooling), 16 :518, E17 :591/:703/:791/:809.

## combined
- legion/LINUX-2309-v7-rows = 31bb6260be (e23d9142 + 7 row files); control legion/LINUX-2309-v7-ctl-ba438879 = 8b05949fe4.
- r7all-head (qpfxs): 1 pass 42 fail (E15b passes). r7all-base (pkvt4): 29 pass 14 fail.
- Classes by finding (28): REGRESSION 23, PRE-EXISTING 3 (3, 12, 14), NEW-API only 2 (5, 9), NOT REPRODUCED 0.

## finding 12 :331 without a ceiling (Main's test, 22:45Z)
- diag commit 0da18813 (legion/LINUX-2309-v7-diag-r12, not for merge) = rows 31bb6260 + a no-ceiling variant of :331.
- r7diag-r12 (linux-2309-omp-test-jbhg4): the no-ceiling variant PASSES at e23d9142 (manual compaction reports DeepSeek's
  1 h deadline, sends nothing); :331 and :362 with the low ceiling fail. => :331 fails only with a ceiling: moved outside R3.
- 22:55Z spec v13: finding 3 also outside R3 (no OpenRouter route or `only` list in LINUX's files); fixed later with 12 and 14
  in a separate member (LINUX-2296 R10). Outside-R3 rows: R7-boundary:160, R7-side:331, :362, R7-runs:176, :212 -> one file
  model-route-rows-round7-outside-r3.test.ts, expected to fail. E17 :809 stays inside (fixed by side slice).
