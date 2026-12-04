rows commit 862fc388cb; ctl a3e2c714a5 (legion/LINUX-2309-v8-ctl-ba438879-recovery)
r10recovery-1 job linux-2309-omp-test-s8mbv @862fc388: 0 pass 6 fail
  K2a/K2b/K2c: isCooling false right after the turn; K2d: 2nd turn [opus x3, sol]; K3a/K3b: routes [sol, opus]
r10recovery-ctl-1 job linux-2309-omp-test-vwqzs @a3e2c714: 3 pass 3 fail
  pass: K2a, K2b, K2d ; fail: K2c (opus not cooling), K3a, K3b (routes [sol, opus])
classes: K2 REGRESSION (K2a,K2b,K2d pass at base; K2c NEW-API, outcome K2d counts); K3 PRE-EXISTING inside R3 (walk after failure), same failure at both
fix 780bc0fddd
