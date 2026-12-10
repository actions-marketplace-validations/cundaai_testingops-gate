# TestingOps quality gate

Tell [TestingOps](https://testingops.ai) that a deployment finished. TestingOps runs the suite's deploy selection against that
deployment and answers with a gate: `pending` while the run goes on, then `passed` or `failed` with the reason and pass rate.
The job waits for the gate and fails when it fails.

## Set up

1. In TestingOps, open a suite, choose **Run on deploy** and add a deploy trigger. The dialog shows the trigger's **deploy URL**
   and **deploy key** (the key only once).
2. Keep the key in a repository or environment secret, for example `TESTINGOPS_DEPLOY_KEY`, and the URL in a variable.

## Use

```yaml
- name: Deploy to staging
  run: ./deploy.sh staging
- name: TestingOps gate
  uses: cundaai/testingops-gate@v1
  with:
    deploy-url: ${{ vars.TESTINGOPS_DEPLOY_URL }}
    deploy-key: ${{ secrets.TESTINGOPS_DEPLOY_KEY }}
    environment: staging
    app-url: https://staging.example.com
```

The action sends the commit (`github.sha`) and ref. `changed-paths` (one per line or comma separated) narrows the run to the
cases those files reach. `wait: false` only starts the run.

| Result | Job |
| --- | --- |
| The gate passed, or the change reaches no case | passes |
| The gate failed, the run was refused (no device or test data), the suite was already running, or TestingOps ignored the event | fails |
| TestingOps could not be reached, a wrong URL or key, an unexpected answer, or no result in time | fails |

A refused or ignored run never passes the gate: a pipeline that turns green without a run would hide that nothing was tested. The key
is never printed. Needs Node 18 or later on the runner (GitHub-hosted runners have it).

## License

MIT, see [LICENSE](LICENSE).
