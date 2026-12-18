How to use the tests.
=====================

The tests here run in the GZ as they need to be able to manage VMs.  Tests are
now bundled into the platform at build time.  To run all tests you can go to
/usr/vm/test in the platform and run:

    touch /lib/sdc/.sdc-test-no-production-data
    ./runtests

This will take some time and run them all.  If you want to run a single test, go
to /usr/vm/test and run:

    touch /lib/sdc/.sdc-test-no-production-data
    ./runtest tests/test-<testname>.js

which will run only that test.

Flexible bhyve disk updates
---------------------------

From the root of a source checkout, run the fault matrix with Node.js.

    node src/vm/tests/bhyve-flex-matrix.js

This runs VM.update with normalized payloads and simulated ZFS, zonecfg and
vminfod calls. It needs neither a global zone nor privileges. It fails each
modeled operation in a successful trace one at a time. After failures it
retries the saved positive budget without replaying any device changes.
Separate cases simulate external volume changes, holds and dependent clones.

Use the summary mode to compare a trusted baseline with the current tree.
It runs each case without injected faults and prints one JSON object per
case. For example, from a checkout with a local master branch, run

    dir=$(mktemp -d)
    git show master:src/vm/node_modules/VM.js > "$dir/base.js"
    node src/vm/tests/bhyve-flex-matrix.js --summary "$dir/base.js" > "$dir/base"
    node src/vm/tests/bhyve-flex-matrix.js --summary > "$dir/current"
    diff -u "$dir/base" "$dir/current"

The comparison covers the saved budget, disk sizes, device attachment,
reservations and aggregate usage. It ignores device numbering. The model
uses fixed snapshot charges and omits RAID-Z overhead. Use the platform
test tests/test-bhyve-flex-update.js in a disposable SmartOS VM to verify
real allocation, rollback and event delivery.
