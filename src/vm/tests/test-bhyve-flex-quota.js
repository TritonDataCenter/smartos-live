/*
 * CDDL HEADER START
 *
 * The contents of this file are subject to the terms of the
 * Common Development and Distribution License, Version 1.0 only
 * (the "License").  You may not use this file except in compliance
 * with the License.
 *
 * You can obtain a copy of the license at http://smartos.org/CDDL
 *
 * See the License for the specific language governing permissions
 * and limitations under the License.
 *
 * When distributing Covered Code, include this CDDL HEADER in each
 * file.
 *
 * If applicable, add the following below this CDDL HEADER, with the
 * fields enclosed by brackets "[]" replaced with your own identifying
 * information: Portions Copyright [yyyy] [name of copyright owner]
 *
 * CDDL HEADER END
 *
 * Regression tests for bhyve quota rollback.
 */

var execFile = require('child_process').execFile;
var VM = require('/usr/vm/node_modules/VM');
var vmtest = require('../common/vmtest.js');

/* jsl:import ../node_modules/nodeunit-plus/index.js */
require('nodeunit-plus');

function fixture() {
    return {
        alias: 'test-flex-update-' + process.pid,
        brand: 'bhyve',
        ram: 256,
        autoboot: false,
        do_not_inventory: true,
        flexible_disk_size: 512,
        disks: [
            {model: 'virtio', size: 128, boot: true},
            {model: 'virtio', size: 64}
        ]
    };
}

function inspect(uuid, cb) {
    VM.load(uuid, function (err, vm) {
        if (err) {
            cb(err);
            return;
        }
        execFile('/usr/sbin/zfs', ['list', '-Hpr', '-o',
            'name,guid,volsize,quota,reservation,refquota,refreservation',
            vm.zfs_filesystem], function (zerr, stdout) {
            cb(zerr, {
                zfs: stdout,
                disks: vm.disks,
                budget: vm.flexible_disk_size,
                free: vm.free_space,
                alias: vm.alias,
                tags: vm.tags,
                metadata: vm.customer_metadata,
                com1: vm.com1,
                com2: vm.com2
            });
        });
    });
}

/*
 * Use independent VMs so a failed assertion cannot alter the next test's
 * starting layout.
 */
function rejectUpdate(name, makeUpdate, expected) {
    test('reject invalid flex before ' + name, function (t) {
        var state = {};
        vmtest.on_new_vm(t, null, fixture(), state, [function (done) {
            inspect(state.uuid, function (err, before) {
                t.ifError(err);
                if (err) {
                    done();
                    return;
                }
                var update = makeUpdate(before.disks[1].path, before);
                VM.update(state.uuid, update, function (updateErr) {
                    var pattern = /exceeds flexible_disk_size/;
                    pattern = expected || pattern;
                    t.ok(updateErr && pattern.test(updateErr.message),
                        'budget error: ' + updateErr);
                    inspect(state.uuid, function (loadErr, after) {
                        t.ifError(loadErr);
                        t.deepEqual(after, before, 'VM and volumes unchanged');
                        done();
                    });
                });
            });
        } ]);
    });
}

rejectUpdate('changing configuration and metadata', function () {
    return {
        alias: 'changed',
        com1: 'socket,/tmp/custom1',
        com2: 'socket,/tmp/custom2',
        set_tags: {project: 'changed'},
        set_customer_metadata: {key: 'changed'},
        flexible_disk_size: 191
    };
});

[null, ''].forEach(function (value) {
    test('clear flex with ' + JSON.stringify(value), function (t) {
        var state = {};
        vmtest.on_new_vm(t, null, fixture(), state, [
            function (cb) {
                VM.update(state.uuid, {flexible_disk_size: value},
                    function (err) {
                        t.ifError(err);
                        cb();
                    });
            }, function (cb) {
                VM.load(state.uuid, function (err, vm) {
                    if (!err) {
                        t.ok(!vm.hasOwnProperty('flexible_disk_size'),
                            'flex attribute removed');
                    }
                    cb(err);
                });
            }
        ]);
    });
});

function reduceReservation(state, cb) {
    VM.update(state.uuid, {
        update_disks: [ {
            path: '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1',
            refreservation: 1
        } ]
    }, cb);
}

test('quota-only update restores automatic disk reservations', function (t) {
    var state = {};
    var payload = fixture();
    var original;

    function reservation(cb) {
        execFile('/usr/sbin/zfs', ['get', '-Hp', '-o', 'value',
            'refreservation', 'zones/' + state.uuid + '/disk1'], cb);
    }

    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            reservation(function (err, value) {
                original = value;
                cb(err);
            });
        }, function (cb) {
            reduceReservation(state, cb);
        }, function (cb) {
            reservation(function (err, value) {
                t.equal(Number(value), 1024 * 1024, 'custom reservation');
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {quota: 2}, cb);
        }, function (cb) {
            reservation(function (err, value) {
                t.equal(value, original, 'restored automatic reservation');
                cb(err);
            });
        }, function (cb) {
            execFile('/usr/bin/dd', ['if=/dev/urandom',
                'of=/dev/zvol/rdsk/zones/' + state.uuid + '/disk1',
                'bs=1024k', 'count=64'], function (err) {
                t.ifError(err);
                cb();
            });
        }
    ]);
});

test('rollback restores quota=none and disk reservation', function (t) {
    var state = {};
    var before;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            reduceReservation(state, cb);
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['set', 'quota=none',
                'zones/' + state.uuid], cb);
        }, function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            // A quota larger than the pool is legal. Its matching
            // reservation fails after ZFS has accepted the quota.
            execFile('/usr/sbin/zpool', ['list', '-Hp', '-o', 'size',
                'zones'], function (err, size) {
                if (err) {
                    cb(err);
                    return;
                }
                VM.update(state.uuid, {
                    flexible_disk_size: Math.ceil(Number(size) / 1048576) + 1
                }, function (updateErr) {
                    t.ok(updateErr && /available space/.test(updateErr.message),
                        'reservation failed for lack of space');
                    t.ok(updateErr
                        && !/rollback failed/.test(updateErr.message),
                        'rollback succeeded');
                    cb();
                });
            });
        }, function (cb) {
            // ZFS rolls back synchronously. The vminfod event for the
            // restored reservation can arrive after the error callback.
            var retries = 20;
            function check() {
                inspect(state.uuid, function (err, after) {
                    if (!err && after.zfs === before.zfs && retries-- > 0
                        && after.disks[1].refreservation
                        !== before.disks[1].refreservation) {
                        setTimeout(check, 100);
                        return;
                    }
                    if (!err) {
                        t.deepEqual(after, before, 'limits and VM restored');
                    }
                    cb(err);
                });
            }
            check();
        }
    ]);
});

test('restore automatic reservations under a tight parent quota', function (t) {
    var state = {};
    var dataset;
    var original;

    function reservation(cb) {
        execFile('/usr/sbin/zfs', ['get', '-Hp', '-o', 'value',
            'refreservation', dataset + '/disk1'], cb);
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            dataset = 'zones/' + state.uuid;
            reservation(function (err, value) {
                original = value;
                cb(err);
            });
        }, function (cb) {
            reduceReservation(state, cb);
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['set', 'reservation=none', dataset], cb);
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['get', '-Hp', '-o', 'value', 'used',
                dataset], function (err, value) {
                if (err) {
                    cb(err);
                    return;
                }
                var quota = Number(value) + 1024 * 1024;
                execFile('/usr/sbin/zfs', ['set', 'quota=' + quota, dataset],
                    cb);
            });
        }, function (cb) {
            VM.update(state.uuid, {quota: 2, flexible_disk_size: 640},
                function (err) {
                    t.ifError(err);
                    cb();
                });
        }, function (cb) {
            reservation(function (err, value) {
                t.equal(value, original, 'restored automatic reservation');
                cb(err);
            });
        }
    ]);
});

test('recheck snapshot writes during a flex update', function (t) {
    var state = {};
    var disk;
    var wrote = false;

    function overwrite(cb) {
        execFile('/usr/bin/dd', ['if=/dev/urandom', 'of=' + disk,
            'bs=1024k', 'count=8'], function (err) {
            if (err) {
                cb(err);
                return;
            }
            execFile('/usr/sbin/zpool', ['sync', 'zones'], cb);
        });
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            disk = '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1';
            overwrite(cb);
        }, function (cb) {
            VM.create_snapshot(state.uuid, 'race', {}, cb);
        }, function (cb) {
            // Schedule a real overwrite between preflight and the second
            // volume query. Leave the ZFS calculation itself unchanged.
            var calculate = VM.volsizeToRefreservation;
            VM.volsizeToRefreservation = function (name, props, log, next) {
                VM.volsizeToRefreservation = calculate;
                overwrite(function (err) {
                    if (err) {
                        next(err);
                        return;
                    }
                    wrote = true;
                    calculate(name, props, log, next);
                });
            };
            VM.update(state.uuid, {flexible_disk_size: 193}, function (err) {
                VM.volsizeToRefreservation = calculate;
                t.ok(wrote, 'wrote during update');
                t.ok(err && /exceeds flexible_disk_size/.test(err.message),
                    'rejected stale budget');
                cb();
            });
        }, function (cb) {
            VM.load(state.uuid, function (err, vm) {
                if (!err) {
                    t.equal(vm.flexible_disk_size, 512, 'original budget');
                }
                cb(err);
            });
        }
    ]);
});
