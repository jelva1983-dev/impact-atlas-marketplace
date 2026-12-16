## Cross-service process checks

Use reverse diagnosis to identify consumers of a change. To follow dependencies,
use forward diagnosis or a forward `atlas_path`. For an ordered process, pass
two to four resolved landmarks to `workflow: {kind: "diagnose", traceSteps: true}`
with `direction: "forward"`. Overlap the last landmark when checking the next
group. Inspect each transition and its evidence. Report the first unproven hop,
including whether the search hit its bounds. If several operations touch the
same table, constrain the path through the intended handler or routine.

An Android client can have a conditional HTTP dependency on a route in an
associated web app. Check the verb, path, service association and build-origin
condition. Distinguish shared data, separate HTTP requests and human actions
from direct calls. An ordered set of static paths does not establish that one
session executed those steps. Execution order requires correlated observations
for that session and environment. The catalog receipt count is scoped to the
traversal; check the specific query and database object directly.
