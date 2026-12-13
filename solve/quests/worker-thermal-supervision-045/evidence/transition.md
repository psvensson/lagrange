# Worker thermal supervision

On 6378c4fa6 the retained adams-gamla series reached 85, 86 and 88 C during
a remote batch. The lane inherited the nested thermal skip. Its dispatch
gate explicitly unskips that setting but checks only between claims, and
its default 60 second interval cannot interrupt an active file. On
669355467 a synthetic missing or disk-only sensor set permitted a real
classified lane to invoke its injected launcher. A missed reading left the
ordinary watchdog ready. A detached and a same-group TERM-resistant sleeper
survived group termination when the leader exited. The same two sleepers
stopped under a Linux PID namespace. Local diagnostic-recheck.json SHA-256
6902f4ba8c28a53201460ee6939640f07ec6607df2c3f6de99f2d81ab720e6d0.

## Transition

The user requires measured native CPU and applicable disk headroom before
heavy remote work and thermal protection while it runs. The SSH shard shell
keeps both locks, the checked-out SHA and the deadline. The existing
placement launcher starts preparation and the worker inside separate
private PID namespaces with the same mapped user and a watchdog as PID 1.
Linux tears down the namespace on its init's exit, including new sessions.
No supported namespace or supervisor means no dispatch. The existing
watchdog drives the live check while the runner may block. The classified
batch and file claimer independently require native measurements on each
admission. Worker skip requests have no authority. The ordinary controller,
CI, nested and nightly contracts remain separate.

The first hot reading or lost required input ends the shard with a typed
thermal refusal. No in-shard resume or retry. The scheduler retains its
reported green and red file rules and places unreported files again.
Cancellation tears down the private namespace before shell cleanup. No
completion is inferred from process exit alone.

## Boundaries and falsifiers

Use synthetic sysfs trees and owned idle children only. Prove missing CPU,
invalid inputs, missing NVMe channels, device loss, heat after a cool start,
a TERM-resistant detached descendant, active interruption and no busy gate
loop. Preserve declaration of absent NVMe, nonworker unmeasurable behavior,
the original first-red policy and deployment scope. Test only local process
and fixture boundaries. No SSH, workload, physical qualification or release
change. The scheduler cannot grant native telemetry to an unavailable host.

## Findings on the implemented boundary

The namespace init can ignore TERM before Node installs handlers. An
owned startup-race probe observed the command start after cancellation.
The wrapper now latches interrupts through fork and takes the PID before
honoring them. On SSH it kills the owned namespace group and waits before
cleanup. A test executes the generated stop trap against an init with no
handlers. TERM remains the normal local loopback policy.

A private PID namespace cannot verify a host's lease records. An owned
temporary live reservation lost both records on the initial worker
attempt. The controller reservation owner now gives that host directory
read-only status inside the worker. Occupied or potentially stale records
prevent admission until a host-side owner clears them. Separate fixture
directories and the controller retain their own stale-PID rules. Live
controller lease observation and the existing per-file outcome rules
are tested independently.

The containment contract is limited to descendants of the launched
programs. A Docker daemon can create separate work outside it, so the
placement fit and the worker's own prerequisite check both exclude
declared Docker work. Host PID inspection, externally launched workloads
and namespace-incompatible execution are outside this worker contract.
The existing lock shells and checkout transport run outside this boundary.
The retained controls do not establish deployment, qualification or
controller policy for non-worker commands.

## Independent rejection and correction

The rejected digest 0f80c059 accepted an unrelated controller's temperature,
let the optional retry bypass a hot claim, settled an already active sibling
after the first hot refusal and pruned live host records through a symlink.
The original review script reproduced the four observations byte for byte
with the rejected implementation restored.

For this attempt, resolve each block device to its actual controller and
require a matching hwmon device link. The retained inventory includes each
controller and sensor binding. Every retry now takes the same file gate before
moving either retained output. A failed gate leaves that attempt red and
transmits the refusal. A worker stop invalidates active siblings before
settlement. A private notification pipe lets the lane reach PID 1 directly
while the classified runner is blocked. Individual tests inherit neither
the pipe nor its environment designation. A real sleeping detached child
stopped on the claim alone while the stage watchdog was deliberately cool.
The existing reservation owner now checks directory device and inode,
including an alias of the parent before lease creation.

All 17 focused checks passed together with 17 interactions. The same
witnesses failed five checks with the rejected sources and 16 on the base.
Raw captures are in test-output/core-045/worker-thermal/review2 in the
isolated worker checkout. No production service, remote SSH or cloud run.
