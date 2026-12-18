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
 * Regression tests for bhyve disk and snapshot accounting.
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
 * Overwriting allocated blocks after a snapshot changes usedbysnapshots
 * without changing zonecfg. Compare reads and searches with live ZFS.
 */
test('free_space accounts for writes after a snapshot', function (t) {
    var state = {};
    var disk;
    var free;

    function writeBlocks(cb) {
        execFile('/usr/bin/dd', ['if=/dev/urandom', 'of=' + disk,
            'bs=1024k', 'count=8'], cb);
    }

    vmtest.on_new_vm(t, null, fixture(), state, [
        function (cb) {
            disk = '/dev/zvol/rdsk/zones/' + state.uuid + '/disk1';
            writeBlocks(cb);
        }, function (cb) {
            VM.create_snapshot(state.uuid, 'space', {}, cb);
        },
        writeBlocks,
        function (cb) {
            execFile('/usr/sbin/zpool', ['sync', 'zones'], cb);
        }, function (cb) {
            execFile('/usr/sbin/zfs', ['list', '-Hpr', '-t', 'volume',
                '-o', 'volsize,usedbysnapshots', 'zones/' + state.uuid],
                function (err, stdout) {
                    if (err) {
                        cb(err);
                        return;
                    }
                    var bytes = stdout.trim().split(/\s+/).reduce(
                        function (total, n) {
                            return total + Number(n);
                        }, 0);
                    free = Math.floor(512 - bytes / (1024 * 1024));
                    t.ok(free < 320, 'snapshot consumes space');
                    execFile('/usr/vm/sbin/vmadm', ['get', state.uuid],
                        function (getErr, json) {
                            if (!getErr) {
                                t.equal(JSON.parse(json).free_space, free,
                                    'free_space matches ZFS');
                            }
                            cb(getErr);
                        });
                });
        }, function (cb) {
            execFile('/usr/vm/sbin/vmadm', ['list', '-Ho', 'free_space',
                'uuid=' + state.uuid], function (err, stdout) {
                t.equal(stdout.trim(), String(free), 'list matches ZFS');
                cb(err);
            });
        }, function (cb) {
            VM.lookup({uuid: state.uuid}, {fields: ['free_space']},
                function (err, rows) {
                    if (!err) {
                        t.equal(rows.length, 1);
                        t.equal(rows[0].free_space, free, 'lookup matches ZFS');
                    }
                    cb(err);
                });
        }, function (cb) {
            VM.lookup({uuid: state.uuid, free_space: String(free)},
                function (err, uuids) {
                    t.deepEqual(uuids, [state.uuid], 'search matches ZFS');
                    cb(err);
                });
        }
    ]);
});

test('file-backed CD-ROM does not consume flexible space', function (t) {
    var state = {};
    var payload = fixture();

    payload.disks.push({
        media: 'cdrom',
        model: 'ahci',
        path: '/usr/share/bhyve/uefi-rom.bin'
    });
    vmtest.on_new_vm(t, null, payload, state, [
        function (cb) {
            inspect(state.uuid, function (err, info) {
                if (!err) {
                    t.equal(info.free, 320, 'cached free space');
                }
                cb(err);
            });
        }, function (cb) {
            VM.load(state.uuid, {refreshFreeSpace: true}, function (err, obj) {
                if (!err) {
                    t.equal(obj.free_space, 320, 'live free space');
                }
                cb(err);
            });
        }
    ]);
});
