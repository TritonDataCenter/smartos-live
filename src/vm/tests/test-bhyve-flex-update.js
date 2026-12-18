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
 * Regression tests for combined bhyve disk and budget updates.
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

rejectUpdate('removing a disk', function (path) {
    return {remove_disks: [path], flexible_disk_size: 127};
});

rejectUpdate('shrinking a disk', function (path) {
    return {
        update_disks: [ {path: path, size: 32, dangerous_allow_shrink: true} ],
        flexible_disk_size: 159
    };
});

rejectUpdate('growing a disk', function (path) {
    return {update_disks: [ {path: path, size: 96} ], flexible_disk_size: 223};
});

rejectUpdate('adding a disk', function () {
    return {
        add_disks: [ {model: 'virtio', size: 32} ],
        flexible_disk_size: 223
    };
});

rejectUpdate('exceeding an unchanged budget', function () {
    return {
        alias: 'changed',
        add_disks: [ {model: 'virtio', size: 321} ],
        flexible_disk_size: 512
    };
});

rejectUpdate('adding a sparse disk without an explicit budget', function () {
    return {
        add_disks: [ {model: 'virtio', size: 321, refreservation: 0} ]
    };
});

rejectUpdate('removal combined with an unapproved shrink',
    function (path, before) {
        return {
            remove_disks: [path],
            update_disks: [ {path: before.disks[0].path, size: 64} ],
            flexible_disk_size: 64
        };
    }, /cannot resize disk/);

test('grow disk and flex budget together', function (t) {
    var state = {};
    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            var path = '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1';
            VM.update(state.uuid, {
                update_disks: [ {path: path, size: 448} ],
                flexible_disk_size: 640
            }, cb);
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks[1].size, 448);
                    t.equal(after.budget, 640);
                    t.equal(after.free, 64);
                }
                cb(err);
            });
        }
    ]);
});

test('apply serial defaults after exact-fit removal', function (t) {
    var state = {};
    var payload = fixture();
    payload.com1 = '';
    payload.com2 = '';
    vmtest.on_new_vm(t, null, payload, state, [function (done) {
        VM.load(state.uuid, function (err, before) {
            t.ifError(err);
            if (err) {
                done();
                return;
            }
            t.ok(!before.com1 && !before.com2, 'no initial serial ports');
            VM.update(state.uuid, {
                alias: 'changed',
                remove_disks: [before.disks[1].path],
                flexible_disk_size: 128
            }, function (updateErr) {
                t.ifError(updateErr);
                VM.load(state.uuid, function (loadErr, after) {
                    t.ifError(loadErr);
                    if (!loadErr) {
                        t.equal(after.com1, '/dev/zconsole');
                        t.equal(after.com2, 'socket,/tmp/vm.ttyb');
                        t.equal(after.alias, 'changed');
                        t.equal(after.free_space, 0);
                        t.equal(after.disks.length, 1);
                    }
                    done();
                });
            });
        });
    } ]);
});

test('failed reload keeps disks and budget together', function (t) {
    var before;
    var state = {};

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            var load = VM.load;
            VM.load = function (uuid, opts, next) {
                if (uuid !== state.uuid) {
                    load.apply(this, arguments);
                    return;
                }
                VM.load = load;
                setImmediate(function () {
                    next(new Error('injected reload failure'));
                });
            };
            VM.update(state.uuid, {
                alias: 'post-save-' + process.pid,
                remove_disks: [before.disks[1].path],
                flexible_disk_size: 128
            }, function (err) {
                VM.load = load;
                t.ok(err && /injected reload failure/.test(err.message));
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.alias, 'post-save-' + process.pid);
                    t.deepEqual(after.disks, before.disks);
                    t.equal(after.budget, before.budget);
                    t.equal(after.zfs, before.zfs);
                }
                cb(err);
            });
        }
    ]);
});

['remove', 'shrink'].forEach(function (op) {
    test('reservation failure before disk ' + op, function (t) {
        var state = {};
        var before;
        var disk;
        var update = {alias: 'changed'};

        function marker(cb) {
            execFile('/usr/bin/dd', ['if=' + disk, 'bs=4096',
                'skip=12288', 'count=1'], {encoding: 'hex'},
                function (err, data) {
                    t.ok(!err && data.length === 8192, 'tail block exists');
                    cb(err, data);
                });
        }

        var tail;
        vmtest.on_new_vm(t, null, fixture(), state, [
            function (cb) {
                disk = '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1';
                execFile('/usr/bin/dd', ['if=/dev/urandom', 'of=' + disk,
                    'bs=4096', 'seek=12288', 'count=1'], cb);
            }, function (cb) {
                marker(function (err, data) {
                    tail = data;
                    cb(err);
                });
            }, function (cb) {
                inspect(state.uuid, function (err, info) {
                    before = info;
                    cb(err);
                });
            }, function (cb) {
                execFile('/usr/sbin/zpool', ['list', '-Hp', '-o', 'size',
                    'zones'], function (err, size) {
                    if (err) {
                        cb(err);
                        return;
                    }
                    if (op === 'remove') {
                        update.remove_disks = [disk];
                        update.flexible_disk_size = 128;
                        update.quota = Math.ceil(Number(size) / 1073741824) + 1;
                    } else {
                        update.update_disks = [ {
                            path: disk, size: 32, dangerous_allow_shrink: true
                        } ];
                        update.flexible_disk_size =
                            Math.ceil(Number(size) / 1048576) + 1;
                    }
                    VM.update(state.uuid, update, function (e) {
                        t.ok(e && /available space/.test(e.message),
                            'reservation rejected: ' + e);
                        cb();
                    });
                });
            }, function (cb) {
                inspect(state.uuid, function (err, info) {
                    t.deepEqual(info, before, 'VM and limits unchanged');
                    cb(err);
                });
            }, function (cb) {
                marker(function (err, data) {
                    t.ifError(err);
                    t.equal(data, tail, 'tail block preserved');
                    cb();
                });
            }
        ]);
    });
});

test('new disk gets automatic reservation when changing flex', function (t) {
    var state = {};
    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            VM.update(state.uuid, {
                flexible_disk_size: 256,
                add_disks: [ {model: 'virtio', size: 64, refreservation: 1} ]
            }, cb);
        }, function (cb) {
            inspect(state.uuid, function (err, vm) {
                if (!err) {
                    t.equal(vm.disks.length, 3);
                    t.equal(vm.disks[2].refreservation,
                        vm.disks[1].refreservation,
                        'same automatic reservation for equal-size disks');
                    t.equal(vm.free, 0);
                }
                cb(err);
            });
        }
    ]);
});

test('a detached volume keeps its disk index', function (t) {
    var state = {};
    var name;
    var guid;

    function readGuid(cb) {
        execFile('/usr/sbin/zfs', ['get', '-Hpo', 'value', 'guid', name], cb);
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            name = 'zones/' + state.uuid + '/disk2';
            execFile('/usr/sbin/zfs', ['create', '-s', '-V', '16M', name],
                cb);
        }, function (cb) {
            readGuid(function (err, value) {
                guid = value;
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {
                add_disks: [ {model: 'virtio', size: 32} ]
            }, function (err) {
                t.ifError(err);
                cb();
            });
        }, function (cb) {
            readGuid(function (err, value) {
                t.ifError(err);
                t.equal(value, guid, 'detached volume survived');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.ok(after.disks.some(function (disk) {
                        return disk.zfs_filesystem === 'zones/' + state.uuid
                            + '/disk3';
                    }), 'allocated a different volume');
                }
                cb(err);
            });
        }
    ]);
});

test('failed disk save does not grow a retained disk', function (t) {
    var cp = require('child_process');
    var state = {};
    var payload = fixture();
    var before;
    var injected = false;

    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            // Fail the device edit, leaving the earlier zonecfg edit alone.
            cp.execFile = function (cmd, args) {
                var child = execFile.apply(this, arguments);
                if (cmd === 'zonecfg' && args.indexOf(state.uuid) !== -1) {
                    var write = child.stdin.write;
                    child.stdin.write = function (input) {
                        if (input.indexOf('remove -F device') !== -1) {
                            injected = true;
                            return write.call(this, 'invalid-command\n');
                        }
                        return write.call(this, input);
                    };
                }
                return child;
            };
            VM.update(state.uuid, {
                remove_disks: [before.disks[1].path],
                update_disks: [ {path: before.disks[0].path, size: 160} ],
                flexible_disk_size: 160
            }, function (err) {
                cp.execFile = execFile;
                t.ok(injected && err, 'device edit failed');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.deepEqual(after.disks, before.disks);
                    t.equal(after.budget, 192);
                    t.equal(after.free, 0);
                    t.equal(after.zfs, before.zfs);
                }
                cb(err);
            });
        }
    ]);
});

test('failed addition only cleans up volumes it created', function (t) {
    var state = {};
    var name;
    var injected = false;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            var calculate = VM.volsizeToRefreservation;
            name = 'zones/' + state.uuid + '/disk3';
            // Create a conflicting volume after indexes have been chosen.
            VM.volsizeToRefreservation = function (vol, props, log, next) {
                if (vol !== name) {
                    calculate(vol, props, log, next);
                    return;
                }
                VM.volsizeToRefreservation = calculate;
                execFile('/usr/sbin/zfs', ['create', '-s', '-V', '16M', name],
                    function (err) {
                        if (err) {
                            next(err);
                            return;
                        }
                        injected = true;
                        calculate(vol, props, log, next);
                    });
            };
            VM.update(state.uuid, {
                add_disks: [
                    {model: 'virtio', size: 32},
                    {model: 'virtio', size: 32}
                ]
            }, function (err) {
                VM.volsizeToRefreservation = calculate;
                t.ok(injected && err, 'second addition failed');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.zfs.indexOf('/disk2\t'), -1,
                        'first addition was rolled back');
                    t.ok(after.zfs.indexOf(name + '\t') !== -1,
                        'conflicting volume was preserved');
                }
                cb(err);
            });
        }
    ]);
});

test('grow retained disk after removing another disk', function (t) {
    var state = {};
    var payload = fixture();

    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            var path = '/dev/zvol/rdsk/zones/' + state.uuid;
            VM.update(state.uuid, {
                remove_disks: [path + '/disk1'],
                update_disks: [ {path: path + '/disk0', size: 160} ],
                flexible_disk_size: 160
            }, cb);
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 1);
                    t.equal(after.disks[0].size, 160);
                    t.equal(after.budget, 160);
                    t.equal(after.free, 0);
                }
                cb(err);
            });
        }
    ]);
});

rejectUpdate('reattaching a removed volume', function (path) {
    return {
        remove_disks: [path],
        add_disks: [
            {model: 'virtio', size: 64, path: path, nocreate: true}
        ]
    };
}, /Conflicting disk operations/);

rejectUpdate('attaching a volume outside the budget', function (path) {
    var outside = path.replace(/\/disk1$/, '-outside');
    return {
        flexible_disk_size: 192,
        add_disks: [
            {model: 'virtio', size: 64, path: outside, nocreate: true}
        ]
    };
}, /Cannot account for disk/);

test('failed shrink preserves the previous budget and limits', function (t) {
    var state = {};
    var before;

    function shrink(cb) {
        VM.update(state.uuid, {
            update_disks: [ {
                path: before.disks[1].path,
                size: 32,
                dangerous_allow_shrink: true
            } ],
            flexible_disk_size: 160
        }, cb);
    }

    var calculate = VM.volsizeToRefreservation;
    var injected = false;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            VM.volsizeToRefreservation = function (vol, props, log, next) {
                if (vol === before.disks[1].zfs_filesystem
                    && props.volsize === 32 * 1024 * 1024) {
                    injected = true;
                    next(new Error('injected shrink failure'));
                    return;
                }
                calculate(vol, props, log, next);
            };
            shrink(function (err) {
                VM.volsizeToRefreservation = calculate;
                t.ok(injected && err, 'failed during shrink');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                t.deepEqual(after, before, 'VM and limits unchanged');
                cb(err);
            });
        }, shrink,
        function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks[1].size, 32);
                    t.equal(after.budget, 160);
                    t.equal(after.free, 0);
                }
                cb(err);
            });
        }
    ]);
});

rejectUpdate('growing into space needed until a shrink succeeds',
    function (disk, before) {
        return {
            flexible_disk_size: 496,
            update_disks: [
                {path: before.disks[0].path, size: 464},
                {path: disk, size: 32, dangerous_allow_shrink: true}
            ]
        };
    });

rejectUpdate('growing alongside a zero-sized shrink', function (disk, before) {
    return {
        update_disks: [
            {path: before.disks[0].path, size: 144},
            {path: disk, size: 0, dangerous_allow_shrink: true}
        ]
    };
}, /positive disk size/);

/*
 * Run in a child so VM.js captures the fault injector at require time.
 * Let the first volsize change reach ZFS, then fail one later command.
 */
function failAfterShrink() {
    var cp = require('child_process');
    var run = cp.execFile;
    var uuid = process.argv[1];
    var fault = process.argv[2];
    var dataset = 'zones/' + uuid;
    var path = '/dev/zvol/rdsk/' + dataset;
    var resized = false;
    var injected = false;
    var changes = [
        {path: path + '/disk1', size: 32, dangerous_allow_shrink: true}
    ];

    if (fault === 'second shrink') {
        changes.push({
            path: path + '/disk0', size: 96, dangerous_allow_shrink: true
        });
    }

    cp.execFile = function (cmd, args, opts, cb) {
        if (cmd === '/usr/sbin/zfs' && args[0] === 'set'
            && args[1] === 'volsize=33554432'
            && args[2] === dataset + '/disk1') {
            return run(cmd, args, opts, function (err, stdout, stderr) {
                resized = !err;
                cb(err, stdout, stderr);
            });
        }
        if (resized && !injected && cmd === '/usr/sbin/zfs'
            && ((fault === 'second shrink' && args[1] === 'volsize=100663296')
            || (fault === 'final quota' && args[0] === 'get'
            && args.indexOf('quota,reservation,refquota,refreservation,used')
                !== -1))) {
            injected = true;
            return setImmediate(function () {
                cb(new Error(fault), '', fault);
            });
        }
        var child = run.apply(this, arguments);
        if (resized && fault === 'budget save' && cmd === 'zonecfg') {
            var write = child.stdin.write;
            child.stdin.write = function (input) {
                if (input.indexOf('flexible-disk-size') !== -1) {
                    injected = true;
                    return write.call(this, 'invalid-command\n');
                }
                return write.call(this, input);
            };
        }
        return child;
    };

    require('/usr/vm/node_modules/VM').update(uuid, {
        flexible_disk_size: 160,
        update_disks: changes
    }, function (err) {
        console.log(JSON.stringify({
            injected: injected, error: err && err.message
        }));
    });
}

['second shrink', 'budget save', 'final quota'].forEach(function (fault) {
    test('report completed shrink on failure of ' + fault, function (t) {
        var state = {};
        vmtest.on_new_vm(t, null, fixture(), state, [
            function (cb) {
                execFile(process.execPath, ['-e',
                    '(' + failAfterShrink.toString() + ')()',
                    state.uuid, fault],
                    function (err, stdout, stderr) {
                        t.ifError(err, stderr);
                        if (!err) {
                            var result = JSON.parse(stdout);
                            t.ok(result.injected, 'reached ' + fault);
                            t.ok(/already shrunk: .*disk1/.test(result.error),
                                'completed shrink: ' + result.error);
                        }
                        cb();
                    });
            }, function (cb) {
                inspect(state.uuid, function (err, after) {
                    if (!err) {
                        t.equal(after.disks[0].size, 128);
                        t.equal(after.disks[1].size, 32);
                        t.equal(after.budget,
                            fault === 'final quota' ? 160 : 512);
                    }
                    cb(err);
                });
            }
        ]);
    });
});

test('snapshot retains the truncated tail of a disk', function (t) {
    var state = {};
    var disk;
    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            disk = '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1';
            execFile('/usr/bin/dd', ['if=/dev/urandom', 'of=' + disk,
                'bs=1024k', 'seek=48', 'count=8'], cb);
        }, function (cb) {
            VM.create_snapshot(state.uuid, 'tail', {}, cb);
        }, function (cb) {
            VM.update(state.uuid, {
                flexible_disk_size: 161,
                update_disks: [
                    {path: disk, size: 32, dangerous_allow_shrink: true}
                ]
            }, function (err) {
                t.ok(err && /exceeds flexible_disk_size/.test(err.message)
                    && /already shrunk: .*disk1/.test(err.message),
                    'report snapshot charge after shrink: ' + err);
                cb();
            });
        }, function (cb) {
            execFile('/usr/sbin/zpool', ['sync', 'zones'], cb);
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks[1].size, 32);
                    t.equal(after.budget, 512);
                    t.ok(after.free >= 0, 'budget covers retained blocks');
                }
                cb(err);
            });
        }
    ]);
});

// Device property updates also remove and re-add the zonecfg device.
['notrim', 'boot', 'model', 'compression'].forEach(function (prop) {
    rejectUpdate('removing and changing ' + prop, function (disk) {
        var update = {path: disk};
        var values = {
            notrim: true, boot: false, model: 'virtio', compression: 'off'
        };
        update[prop] = values[prop];
        return {remove_disks: [disk], update_disks: [update]};
    }, /Conflicting disk operations/);
});

[32, 128].forEach(function (cached) {
    test('reject stale disk size of ' + cached + ' MiB', function (t) {
        var client = require('/usr/vm/node_modules/vminfod/client');
        var Stream = client.VminfodEventStream;
        var state = {};
        var before;
        var injected = false;

        vmtest.on_new_vm(t, null, fixture(), state, [
            function (cb) {
                inspect(state.uuid, function (err, info) {
                    before = info;
                    cb(err);
                });
            }, function (cb) {
                // Change only the initial vminfod view. ZFS still has 64 MiB.
                client.VminfodEventStream = function (opts) {
                    client.VminfodEventStream = Stream;
                    var stream = new Stream(opts);
                    stream.once('ready', function (ev) {
                        ev.vms[state.uuid].disks[1].size = cached;
                        injected = true;
                    });
                    return stream;
                };
                VM.update(state.uuid, {
                    flexible_disk_size: 256,
                    update_disks: [ {
                        path: before.disks[1].path,
                        size: cached === 32 ? 48 : 96,
                        dangerous_allow_shrink: true
                    } ]
                }, function (err) {
                    client.VminfodEventStream = Stream;
                    t.ok(injected && err
                        && /stale disk size/i.test(err.message),
                        'reject inconsistent inventory: ' + err);
                    cb();
                });
            }, function (cb) {
                inspect(state.uuid, function (err, after) {
                    t.deepEqual(after, before, 'VM and ZFS limits unchanged');
                    cb(err);
                });
            }
        ]);
    });
});

test('retry after final quota failure releases temporary space', function (t) {
    var state = {};
    var temporary;

    function limits(cb) {
        execFile('/usr/sbin/zfs', ['get', '-Hpo', 'value',
            'quota,reservation', 'zones/' + state.uuid], function (err, out) {
            cb(err, out.trim().split(/\s+/).map(Number));
        });
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            execFile(process.execPath, ['-e',
                '(' + failAfterShrink.toString() + ')()', state.uuid,
                'final quota'], function (err, stdout) {
                if (!err) {
                    var result = JSON.parse(stdout);
                    t.ok(result.injected && result.error, 'final read failed');
                }
                cb(err);
            });
        }, function (cb) {
            limits(function (err, values) {
                temporary = values;
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {
                flexible_disk_size: 160,
                update_disks: [ {
                    path: '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1',
                    size: 32, dangerous_allow_shrink: true
                } ]
            }, cb);
        }, function (cb) {
            limits(function (err, values) {
                t.ok(values[0] < temporary[0], 'lowered temporary quota');
                t.ok(values[1] < temporary[1], 'released excess reservation');
                t.equal(values[0], values[1], 'matching parent limits');
                cb(err);
            });
        }
    ]);
});

function failAdditionCleanup() {
    var cp = require('child_process');
    var run = cp.execFile;
    var uuid = process.argv[1];
    var prefix = 'zones/' + uuid + '/disk';

    cp.execFile = function (cmd, args, opts, cb) {
        var name = args[args.length - 1];
        var msg;
        if (cmd === '/usr/sbin/zfs') {
            if (args[0] === 'create' && name === prefix + '4') {
                msg = 'failed third addition';
            } else if (args[0] === 'destroy' && name === prefix + '2') {
                msg = 'failed first cleanup';
            }
        }
        if (msg) {
            return setImmediate(function () {
                cb(new Error(msg), '', msg);
            });
        }
        return run.apply(this, arguments);
    };
    require('/usr/vm/node_modules/VM').update(uuid, {
        add_disks: [
            {model: 'virtio', size: 32},
            {model: 'virtio', size: 32},
            {model: 'virtio', size: 32}
        ]
    }, function (err) {
        console.log(err && err.message);
    });
}

test('failed cleanup still removes other new volumes', function (t) {
    var state = {};
    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            execFile(process.execPath, ['-e',
                '(' + failAdditionCleanup.toString() + ')()', state.uuid],
                function (err, stdout) {
                    t.ok(/failed third addition/.test(stdout),
                        'original error');
                    t.ok(stdout.indexOf('zones/' + state.uuid + '/disk2') >= 0,
                        'names volume requiring cleanup');
                    cb(err);
                });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 2);
                    t.ok(after.zfs.indexOf('/disk2\t') !== -1, 'failed delete');
                    t.equal(after.zfs.indexOf('/disk3\t'), -1, 'continued');
                    t.equal(after.zfs.indexOf('/disk4\t'), -1, 'never created');
                }
                cb(err);
            });
        }
    ]);
});

['hold', 'clone'].forEach(function (blocker) {
    test('reject removal before growth with snapshot ' + blocker, function (t) {
        var state = {};
        var before;
        var snap;
        var clone;
        var payload = fixture();

        payload.flexible_disk_size = 192;
        vmtest.on_new_vm(t, null, payload, state, [
            function (cb) {
                snap = 'zones/' + state.uuid + '/disk1@blocked';
                clone = 'zones/' + state.uuid + '-clone';
                execFile('/usr/sbin/zfs', ['snapshot', snap], cb);
            }, function (cb) {
                inspect(state.uuid, function (err, info) {
                    before = info;
                    cb(err);
                });
            }, function (cb) {
                var args = blocker === 'hold' ? ['hold', 'test', snap]
                    : ['clone', snap, clone];
                execFile('/usr/sbin/zfs', args, cb);
            }, function (cb) {
                VM.update(state.uuid, {
                    remove_disks: [before.disks[1].path],
                    update_disks: [ {path: before.disks[0].path, size: 160} ],
                    flexible_disk_size: 160
                }, function (err) {
                    t.ok(err && err.message.indexOf(snap) !== -1,
                        'reported blocking snapshot: ' + err);
                    var args = blocker === 'hold' ? ['release', 'test', snap]
                        : ['destroy', clone];
                    execFile('/usr/sbin/zfs', args, cb);
                });
            }, function (cb) {
                inspect(state.uuid, function (err, after) {
                    t.deepEqual(after, before, 'devices and limits unchanged');
                    cb(err);
                });
            }
        ]);
    });
});

test('retry add and shrink after a failed shrink', function (t) {
    var state = {};
    var before;
    var calculate = VM.volsizeToRefreservation;
    var injected = false;

    function update(cb) {
        VM.update(state.uuid, {
            flexible_disk_size: 256,
            add_disks: [ {model: 'virtio', size: 32} ],
            update_disks: [ {
                path: before.disks[1].path,
                size: 32,
                dangerous_allow_shrink: true
            } ]
        }, cb);
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            VM.volsizeToRefreservation = function (vol, props, log, next) {
                if (vol === before.disks[1].zfs_filesystem
                    && props.volsize === 32 * 1024 * 1024) {
                    injected = true;
                    next(new Error('injected shrink failure'));
                    return;
                }
                calculate(vol, props, log, next);
            };
            update(function (err) {
                VM.volsizeToRefreservation = calculate;
                t.ok(injected && err, 'failed during shrink');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                t.deepEqual(after, before, 'no extra device or volume');
                cb(err);
            });
        }, update,
        function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 3, 'only one addition');
                    t.equal(after.disks[1].size, 32);
                    t.equal(after.budget, 256);
                    t.equal(after.free, 64);
                }
                cb(err);
            });
        }
    ]);
});

test('late hold blocks growth after a partial removal', function (t) {
    var state = {};
    var before;
    var load = VM.load;
    var snap;
    var held = false;

    var payload = fixture();
    payload.disks.push({model: 'virtio', size: 16});
    payload.flexible_disk_size = 208;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                before = info;
                cb(err);
            });
        }, function (cb) {
            snap = before.disks[2].zfs_filesystem + '@late';
            execFile('/usr/sbin/zfs', ['snapshot', snap], cb);
        }, function (cb) {
            // Add the hold after preflight but before the device edit.
            VM.load = function (uuid, opts, next) {
                VM.load = load;
                execFile('/usr/sbin/zfs', ['hold', 'test', snap],
                    function (err) {
                        if (err) {
                            next(err);
                            return;
                        }
                        held = true;
                        load(uuid, opts, next);
                    });
            };
            VM.update(state.uuid, {
                remove_disks: [before.disks[1].path, before.disks[2].path],
                update_disks: [ {path: before.disks[0].path, size: 200} ],
                flexible_disk_size: 200
            }, function (err) {
                VM.load = load;
                t.ok(held && err && /check detached volumes/.test(err.message),
                    'reported detached volume: ' + err);
                t.ok(err && /already removed: \S+disk1/.test(err.message),
                    'reported completed removal: ' + err);
                if (held) {
                    execFile('/usr/sbin/zfs', ['release', 'test', snap], cb);
                    return;
                }
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.budget, before.budget);
                    t.equal(after.disks.length, 1);
                    t.equal(after.disks[0].size, 128, 'no premature growth');
                    t.equal(after.zfs.indexOf(before.disks[1].zfs_filesystem),
                        -1, 'first volume was destroyed');
                    t.ok(after.zfs.indexOf(before.disks[2].zfs_filesystem)
                        !== -1, 'detached volume still present');
                }
                cb(err);
            });
        }
    ]);
});

test('report additions committed before a reload failure', function (t) {
    var state = {};
    var load = VM.load;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            VM.load = function (uuid, opts, next) {
                VM.load = load;
                next(new Error('injected reload failure'));
            };
            VM.update(state.uuid, {
                add_disks: [ {model: 'virtio', size: 32} ]
            }, function (err) {
                VM.load = load;
                t.ok(err && /already added: .*disk2/.test(err.message),
                    'reported committed disk: ' + err);
                cb();
            });
        }, function (cb) {
            var disk = 'zones/' + state.uuid + '/disk2';
            execFile('/usr/sbin/zonecfg', ['-z', state.uuid, 'info', 'device'],
                function (err, out) {
                    t.ok(out.indexOf('/dev/zvol/rdsk/' + disk) !== -1,
                        'device committed to zonecfg');
                    cb(err);
                });
        }, function (cb) {
            // The injected failure cancels the vminfod watch. Verify the
            // volume immediately and allow time for the cached device list.
            var retries = 20;
            function check() {
                inspect(state.uuid, function (err, after) {
                    if (err) {
                        cb(err);
                        return;
                    }
                    var created = after.zfs.indexOf('/disk2') !== -1;
                    if (created && after.disks.length === 2 && retries-- > 0) {
                        setTimeout(check, 100);
                        return;
                    }
                    t.ok(created, 'new volume exists');
                    t.equal(after.disks.length, 3);
                    t.equal(after.free, 288);
                    cb();
                });
            }
            check();
        }
    ]);
});

test('shrink uses the original disk reservation', function (t) {
    var state = {};
    var payload = fixture();
    var initial;
    var middle;
    var mib = 1024 * 1024;

    function limits(cb) {
        execFile('/usr/sbin/zfs', ['get', '-Hpo', 'value',
            'quota,reservation', 'zones/' + state.uuid], function (err, out) {
            cb(err, out.trim().split(/\s+/).map(Number));
        });
    }

    payload.disks.push({model: 'virtio', size: 64});
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            limits(function (err, values) {
                initial = values;
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {update_disks: [ {
                path: '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1',
                size: 32, dangerous_allow_shrink: true
            } ]}, cb);
        }, function (cb) {
            limits(function (err, values) {
                middle = values;
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {update_disks: [ {
                path: '/dev/zvol/rdsk/zones/' + state.uuid + '/disk2',
                size: 32, dangerous_allow_shrink: true, refreservation: 1
            } ]}, cb);
        }, function (cb) {
            limits(function (err, values) {
                values.forEach(function (value, i) {
                    t.equal(value - middle[i], middle[i] - initial[i],
                        'same parent adjustment for equal shrinks');
                });
                cb(err);
            });
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['get', '-Hpo', 'value',
                'volsize,refreservation', 'zones/' + state.uuid + '/disk2'],
                function (err, out) {
                    t.deepEqual(out.trim().split(/\s+/).map(Number),
                        [32 * mib, mib], 'requested size and reservation');
                    cb(err);
                });
        }
    ]);
});

test('report removal when saving the smaller budget fails', function (t) {
    var cp = require('child_process');
    var state = {};
    var injected = false;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            cp.execFile = function (cmd, args) {
                var child = execFile.apply(this, arguments);
                if (cmd === 'zonecfg' && args.indexOf(state.uuid) !== -1) {
                    var write = child.stdin.write;
                    child.stdin.write = function (input) {
                        if (input.indexOf('flexible-disk-size') !== -1) {
                            injected = true;
                            return write.call(this, 'invalid-command\n');
                        }
                        return write.call(this, input);
                    };
                }
                return child;
            };
            VM.update(state.uuid, {
                remove_disks: ['/dev/zvol/rdsk/zones/' + state.uuid + '/disk1'],
                flexible_disk_size: 128
            }, function (err) {
                cp.execFile = execFile;
                t.ok(injected && err && /already removed: .*disk1/.test(
                    err.message), 'reported completed removal: ' + err);
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 1);
                    t.equal(after.zfs.indexOf('/disk1'), -1);
                    t.equal(after.budget, 512);
                }
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {flexible_disk_size: 128}, cb);
        }
    ]);
});

test('failed growth reports space already reclaimed', function (t) {
    var state = {};
    var payload = fixture();
    var calculate = VM.volsizeToRefreservation;
    var injected = false;
    var path;

    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            path = '/dev/zvol/rdsk/zones/' + state.uuid;
            VM.volsizeToRefreservation = function (vol, props, log, next) {
                if (vol === 'zones/' + state.uuid + '/disk0'
                    && props.volsize === 160 * 1024 * 1024) {
                    injected = true;
                    next(new Error('injected growth failure'));
                    return;
                }
                calculate(vol, props, log, next);
            };
            VM.update(state.uuid, {
                remove_disks: [path + '/disk1'],
                update_disks: [ {path: path + '/disk0', size: 160} ],
                flexible_disk_size: 160
            }, function (err) {
                VM.volsizeToRefreservation = calculate;
                t.ok(injected && err && /already removed: .*disk1/.test(
                    err.message), 'reported completed removal: ' + err);
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 1);
                    t.equal(after.disks[0].size, 128);
                    t.equal(after.zfs.indexOf('/disk1'), -1);
                    t.equal(after.budget, 192);
                }
                cb(err);
            });
        }, function (cb) {
            VM.update(state.uuid, {
                update_disks: [ {path: path + '/disk0', size: 160} ],
                flexible_disk_size: 160
            }, cb);
        }
    ]);
});

test('growth rejects a live size change after preflight', function (t) {
    var state = {};
    var load = VM.load;
    var name;
    var changed = false;

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            name = 'zones/' + state.uuid + '/disk0';
            VM.load = function (uuid, opts, next) {
                VM.load = load;
                execFile('/usr/sbin/zfs', ['set', 'volsize=192M', name],
                    function (err) {
                        if (err) {
                            next(err);
                            return;
                        }
                        changed = true;
                        load(uuid, opts, next);
                    });
            };
            VM.update(state.uuid, {update_disks: [ {
                path: '/dev/zvol/rdsk/' + name, size: 160
            } ]}, function (err) {
                VM.load = load;
                t.ok(changed && err && /stale disk size/i.test(err.message),
                    'rejected unapproved shrink: ' + err);
                cb();
            });
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['get', '-Hpo', 'value', 'volsize',
                name], function (err, size) {
                t.equal(Number(size), 192 * 1024 * 1024, 'live size preserved');
                cb(err);
            });
        }
    ]);
});

test('late hold during an exact-fit disk replacement', function (t) {
    var state = {};
    var payload = fixture();
    var load = VM.load;
    var snap;
    var held = false;

    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            snap = 'zones/' + state.uuid + '/disk1@late';
            execFile('/usr/sbin/zfs', ['snapshot', snap], cb);
        }, function (cb) {
            VM.load = function (uuid, opts, next) {
                VM.load = load;
                execFile('/usr/sbin/zfs', ['hold', 'test', snap],
                    function (err) {
                        if (err) {
                            next(err);
                            return;
                        }
                        held = true;
                        load(uuid, opts, next);
                    });
            };
            VM.update(state.uuid, {
                remove_disks: ['/dev/zvol/rdsk/zones/' + state.uuid + '/disk1'],
                add_disks: [ {model: 'virtio', size: 64} ]
            }, function (err) {
                VM.load = load;
                t.ok(held && err, 'removal blocked by late hold');
                if (held) {
                    execFile('/usr/sbin/zfs', ['release', 'test', snap], cb);
                    return;
                }
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.budget, 192);
                    t.ok(after.zfs.indexOf('/disk1') !== -1, 'original kept');
                    t.equal(after.zfs.indexOf('/disk2'), -1, 'no extra volume');
                }
                cb(err);
            });
        }, function (cb) {
            execFile('/usr/sbin/zonecfg', ['-z', state.uuid, 'info', 'device'],
                function (err, out) {
                    t.equal(out.indexOf('/disk2'), -1, 'no replacement device');
                    cb(err);
                });
        }
    ]);
});

test('independent reservation failure precedes destruction', function (t) {
    var state = {};
    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            var path = '/dev/zvol/rdsk/zones/' + state.uuid;
            VM.update(state.uuid, {
                remove_disks: [path + '/disk1'],
                update_disks: [ {
                    path: path + '/disk0', size: 160, refreservation: 4096
                } ]
            }, function (err) {
                t.ok(err && /refreservation|space|quota/i.test(err.message),
                    'reservation exceeds parent quota: ' + err);
                t.ok(err && /already grown: .*disk0/.test(err.message),
                    'completed growth reported');
                cb();
            });
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.ok(after.zfs.indexOf('/disk1') !== -1,
                        'original still present');
                }
                cb(err);
            });
        }
    ]);
});

test('exact-fit replacement commits once after removal', function (t) {
    var state = {};
    var payload = fixture();
    payload.flexible_disk_size = 192;
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            VM.update(state.uuid, {
                remove_disks: ['/dev/zvol/rdsk/zones/' + state.uuid + '/disk1'],
                add_disks: [ {model: 'virtio', size: 64} ]
            }, cb);
        }, function (cb) {
            inspect(state.uuid, function (err, after) {
                if (!err) {
                    t.equal(after.disks.length, 2);
                    t.equal(after.disks[1].zfs_filesystem,
                        'zones/' + state.uuid + '/disk2');
                    t.equal(after.zfs.indexOf('/disk1'), -1);
                    t.equal(after.free, 0);
                }
                cb(err);
            });
        }
    ]);
});
