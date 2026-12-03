LINUX-2309 v6 build notes and Job runners (scratch branch, not for review).
Rebuild a work dir: clone cybermonklabs/oh-my-pi (full, no blob filter) to $TMPDIR/r2309w/omp-full;
copy jobrunner/ to $TMPDIR/r2309w/jobrunner; there run `gcloud container clusters get-credentials`
for theorem-multikueue and theorem-us-central1 into multikueue-kubeconfig and central-kubeconfig
(agent-infra legion/references/reads.md, "The MultiKueue manager"), and save the bash block of the
running-heavy-jobs skill's references/job-where.md as job_where.sh. Branches: legion/LINUX-2309-v6
(member), -v6-wip, -v6-tests, -v6-rows, -v6-ctl-<base>.
