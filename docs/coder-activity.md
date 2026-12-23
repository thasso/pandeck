# Keep a Coder workspace awake during Pandeck work

A Pandeck instance can report its own activity to Coder so quiet work gets the
same opportunity to keep a workspace awake as work that uses CPU. This is
opt-in. Without the app slug there is no activity polling, socket access, status
message or About card. [Gateway workspace management](coder-workspaces.md) is
separate. It uses a per-user Coder token and does not enable local activity
reporting.

## Enable on one instance

Follow the [deployment setup](deployment.md#coder-workspace-activity). Set
`ASSISTANT_CODER_APP_SLUG` to the workspace app's slug. Pandeck sends reports
straight to the local Coder workspace agent socket API, measured against the
Coder v2.37.15 protocol. Use the same socket owner and filesystem namespace as
the agent. No Coder CLI, user credential or gateway is involved. Configure only
one Pandeck instance for a workspace app: two reporting the same slug can
overwrite each other's status. To turn this off, remove the slug and restart
Pandeck.

## What counts as work

- Running agent turns across harnesses, even if nobody is watching or the turn
  is waiting for model output. Unattended and delegated turns count.
- Active background jobs, including jobs still launching and services such as a
  dev server. Monitors count separately. An empty retained host does not count.
- Active unexpired Watches, even between checks.

An idle open session, an unanswered approval or question left behind by a
finished turn, an ended job, a paused or expired Watch, and a future Schedule
are not work. The Pandeck read is `readInstanceActivity` in
`app/server/src/instanceActivity.ts`. It samples the live count and reads the
stores without modifying them. It does not change delivery, admission, drain or
Watch expiry and does not establish how long the instance was idle.

Pandeck reports the initial state, reports when it goes from working to idle or
back, and renews working every ten minutes after the last successful working
report. Turn events trigger a sample; jobs, monitors and Watches are sampled
within 30 seconds. A change to the counts alone does not trigger a write.
Reports contain only the app slug, state and aggregate counts. No session names,
commands, Watch targets or URLs are sent. During a deployment drain reporting
continues normally until the process exits, with no special shutdown report.
After a restart Pandeck reports what it sees then.

## See the last result

Open **Settings → About → Coder workspace** to see Pandeck's activity, counts
and last report result. If the socket is missing or inaccessible, the agent
rejects the request, or the response times out or is invalid, the card shows a
short reason and the last successful report if there was one. Retries start at
15 seconds and double up to ten minutes. If Pandeck cannot read activity, it
waits for a fresh sample rather than reporting false idle.

A successful report means Coder accepted the status, not that the workspace
deadline moved. Coder decides bumps and honors its template and mandatory
limits. It can apply one more bump when leaving working. Idle does not stop the
workspace or shorten its existing deadline. After enabling for the first time,
check the card during a real turn to confirm the installed agent accepts the
report. Reporting does not change the workspace's stop policy. The separate
[Schedule wake](schedules.md#schedule-wake) controller uses the same activity
read for its idle check without changing how reports reach Coder.
