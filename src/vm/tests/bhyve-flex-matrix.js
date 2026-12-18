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
 * Run with node src/vm/tests/bhyve-flex-matrix.js from a source checkout.
 * Exercise the actual VM.update control flow with normalized payloads.
 * No host commands. Fail each storage/configuration call in a successful
 * trace in turn, and check the surviving devices and volume accounting.
 * SmartOS integration tests cover real ZFS charges and vminfod events.
 */

var assert = require('assert');
var async = require('../../node_modules/async');
var fs = require('fs');
var path = require('path');
var util = require('util');
var vm = require('vm');
var mib = 1024 * 1024;
var uuid = '12345678-1234-1234-1234-123456789abc';
var root = 'zones/' + uuid;
var prefix = '/dev/zvol/rdsk/' + root + '/disk';
var summary = process.argv[2] === '--summary';
var filename = (summary && process.argv[3])
    || path.join(__dirname, '../node_modules/VM.js');
var source = fs.readFileSync(filename, 'utf8');
var total = 0;
var failures = 0;
var retries = 0;

function noop() {}
function pass() {
    arguments[arguments.length - 1]();
}
function copy(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function platform(name) {
    switch (path.basename(name)) {
    case 'platform_node_version': return {assert: noop};
    case 'assert-plus': return require('../../node_modules/assert-plus');
    case 'async': return async;
    case 'vasync': return {
        waterfall: async.waterfall,
        forEachPipeline: function (opts, cb) {
            async.forEachSeries(opts.inputs, opts.func, function (err) {
                cb(err, {});
            });
        },
        parallel: function (opts, cb) { async.parallel(opts.funcs, cb); }
    };
    case 'path': return path;
    case 'util': return {
        format: util.format, isError: util.isError || util.types.isNativeError
    };
    case 'sprintf': return {sprintf: util.format};
    case 'jsprim': return {deepCopy: copy, parseInteger: Number};
    case 'diff': return noop;
    case 'qlocker': return {lock: function (_, cb) { cb(null, pass); }};
    case 'props': return {
        BRAND_OPTIONS: {bhyve: {features: {type: 'BHYVE'}}},
        KEEP_ZERO_PROPERTIES: [],
        UPDATABLE_DISK_PROPS: ['model', 'boot'],
        PAYLOAD_PROPERTIES: {
            'disks.*.size': {},
            'disks.*.refreservation': {}
        }
    };
    default: return {};
    }
}

var api = {require: platform, process: {env: {}}, Buffer: function (value) {
    return Buffer.from(value);
}};
api.exports = api;
vm.runInNewContext(source, api, {filename: 'VM.js'});
var log = {debug: noop, trace: noop, error: noop, warn: noop, info: noop};
api.ensureLogging = noop;
api.normalizePayload = pass;
api.buildDockerLogZonecfg = api.buildNicZonecfg = function () { return ''; };
api.trim = api.rtrim = function (s) { return s.trim(); };
api.vminfod.VminfodEventStream = function () {
    this.once = function (_, cb) { cb({}); };
    this.watchForChanges = function (_, changes, opts, cb) {
        cb();
        return noop;
    };
    this.stop = noop;
};

function run(spec, fault, done) {
    var volumes = {};
    var devices = {};
    var trace = [];
    var removed = [];
    var budget = spec.start;
    var parent = {
        quota: (1024 + budget) * mib, reservation: (1024 + budget) * mib,
        refquota: 1024 * mib, refreservation: 1023 * mib
    };
    var disks = [128, 64].map(function (size, i) {
        var name = root + '/disk' + i;
        devices[prefix + i] = true;
        volumes[name] = volume(size);
        return {path: prefix + i, size: size, model: 'virtio',
            zfs_filesystem: name};
    });
    volumes[root + '/disk0'].usedbysnapshots = (spec.snap || 0) * mib;
    if (spec.custom) {
        volumes[root + '/disk1'].refreservation = mib;
    }
    var original = {uuid: uuid, brand: 'bhyve', zpool: 'zones', quota: 1,
        zfs_filesystem: root, flexible_disk_size: budget, disks: disks};
    var payload = copy(spec.payload);

    function volume(size) {
        return {volsize: size * mib, refreservation: size * mib,
            usedbysnapshots: 0, copies: 1, volblocksize: 8192};
    }

    function usage() {
        return Object.keys(volumes).reduce(function (n, name) {
            return n + volumes[name].volsize + volumes[name].usedbysnapshots;
        }, 0) / mib;
    }

    function fail(label, cb) {
        trace.push(label);
        if (fault === trace.length || fault === label) {
            cb(new Error(label), {stdout: '', stderr: label});
            return true;
        }
        return false;
    }

    api.vminfodEventGetVM = function () { return copy(original); };
    api.load = function (id, opts, cb) {
        if (fail('reload', cb)) {
            return;
        }
        if (fault === 'concurrent growth') {
            volumes[root + '/disk0'] = volume(192);
        }
        cb(null, copy(original));
    };
    ['updateMetadata', 'updateRoutes', 'updateVnicProperties',
        'restartMetadataService', 'updateFirewallData'].forEach(function (key) {
        api[key] = function () {
            var cb = arguments[arguments.length - 1];
            if (!fail(key, cb)) {
                cb();
            }
        };
    });
    api.volsizeToRefreservation = function (name, opts, logger, cb) {
        if (fault === 'growth during dry run' && opts.volsize === 160 * mib) {
            volumes[root + '/disk0'] = volume(192);
        }
        if (!fail('calculate reservation', cb)) {
            cb(null, opts.volsize);
        }
    };
    api.createVolume = function (disk, opts, cb) {
        if (!fail('create', cb)) {
            disk.path = '/dev/zvol/rdsk/' + disk.zfs_filesystem;
            volumes[disk.zfs_filesystem] = volume(disk.size);
            cb();
        }
    };
    api.zonecfg = function (id, args, opts, cb) {
        var text = opts.stdin;
        if (fail('zonecfg', cb)) {
            return;
        }
        text.split(/[\x3b\n]/).forEach(function (line) {
            line = line.trim();
            if (line.indexOf('remove -F device match=') === 0) {
                delete devices[line.split('=')[1]];
            }
            if (line.indexOf('set match=') === 0) {
                devices[line.split('=')[1]] = true;
            }
        });
        if (text.indexOf('flexible-disk-size') !== -1) {
            budget = payload.flexible_disk_size || 0;
        }
        cb(null, {});
    };
    api.zfs = function (args, logger, cb) {
        var name = args[args.length - 1];
        var props = name === root ? parent : volumes[name];
        var output = '';
        var label = args[0];
        if (label === 'set') {
            label = args[1].split('=')[0] + ' ' + path.basename(name);
        }
        if (fail(label, cb)) {
            return;
        }
        switch (args[0]) {
        case 'list':
            if (args[2] === 'snapshot' && spec.blocker) {
                output = name + '@test\t' + spec.blocker;
            }
            // Legacy setQuotaBhyve lists reservations separately.
            if (args[3] === 'volume') {
                output = Object.keys(volumes).map(function (ds) {
                    return volumes[ds].refreservation;
                }).join('\n');
            }
            if (args[2] === 'volume') {
                output = Object.keys(volumes).map(function (ds) {
                    return [ds, volumes[ds].volsize, volumes[ds].refreservation,
                        volumes[ds].usedbysnapshots, 8192, 1].join('\t');
                }).join('\n');
            }
            break;
        case 'get':
            parent.used = (1023 + usage()) * mib;
            output = args[3] === 'origin' ? '-' : args[3].split(',').map(
                function (key) { return key + '\t' + props[key]; }).join('\n');
            break;
        case 'set':
            args.slice(1, -1).forEach(function (pair) {
                var kv = pair.split('=');
                var value = kv[1];
                // Model automatic reservations without RAID-Z overhead.
                if (kv[0] === 'volsize'
                    && props.volsize === props.refreservation) {
                    props.refreservation = Number(value);
                }
                props[kv[0]] = value === 'auto' ? props.volsize
                    : value === 'none' ? 0
                    : /M$/.test(value) ? parseInt(value, 10) * mib
                    : Number(value);
            });
            break;
        case 'destroy':
            if (spec.blocker) {
                cb(new Error('snapshot in use'), {stdout: '', stderr: 'busy'});
                return;
            }
            if (!summary) {
                assert(!devices['/dev/zvol/rdsk/' + name], 'destroy attached');
            }
            delete volumes[name];
            removed.push(name);
            break;
        default:
            throw new Error(args.join(' '));
        }
        cb(null, {stdout: output, stderr: ''});
    };

    api.update(uuid, payload, {log: log}, function (err) {
        total++;
        if (summary) {
            // Compare layouts independently of device index allocation.
            var layout = Object.keys(volumes).map(function (name) {
                var v = volumes[name];
                return [v.volsize / mib, v.refreservation / mib,
                    Boolean(devices['/dev/zvol/rdsk/' + name])];
            }).sort();
            console.log(JSON.stringify({name: spec.name, budget: budget,
                usage: usage(), layout: layout,
                error: err ? err.message : null}));

            setImmediate(done, null, trace);
            return;
        }
        var problems = [];
        if (Boolean(err) !== Boolean(fault || spec.reject)) {
            problems.push('unexpected result: ' + err);
        }
        if (budget && usage() > budget) {
            problems.push('usage ' + usage() + ' > ' + budget);
        }
        Object.keys(devices).forEach(function (device) {
            if (!volumes[device.slice('/dev/zvol/rdsk/'.length)]) {
                problems.push('missing backing volume');
            }
        });
        if ((fault === 'concurrent growth' || fault === 'growth during dry run')
            && volumes[root + '/disk0'].volsize !== 192 * mib) {
            problems.push('unapproved shrink');
        }
        if (fault === 'refreservation disk0' && removed.length) {
            problems.push('premature destroy');
        }
        if (!err && usage() !== spec.expected) {
            problems.push('unexpected final size ' + usage());
        }
        var requested = spec.payload.flexible_disk_size;
        if (!err && budget !== (requested === undefined ? spec.start
            : requested)) {
            problems.push('incorrect final budget');
        }
        if (spec.reject && trace.some(function (label) {
            return label !== 'list';
        })) {
            problems.push('invalid request advanced beyond preflight');
        }
        if (!err && Object.keys(devices).length !== Object.keys(volumes)
            .length) {
            problems.push('detached volume after success');
        }
        if (err) {
            disks.forEach(function (disk) {
                var vol = volumes[disk.zfs_filesystem];
                if (vol && vol.volsize !== disk.size * mib
                    && typeof (fault) === 'number'
                    && err.message.indexOf(disk.path) === -1) {
                    problems.push('unreported resize of ' + disk.path);
                }
            });
            removed.forEach(function (name) {
                var existed = disks.some(function (disk) {
                    return disk.zfs_filesystem === name;
                });
                if (existed && err.message.indexOf(name) === -1) {
                    problems.push('unreported destruction of ' + name);
                }
            });
            Object.keys(volumes).forEach(function (name) {
                if (!devices['/dev/zvol/rdsk/' + name]
                    && err.message.indexOf(name) === -1) {
                    problems.push('unreported detached volume ' + name);
                }
            });
        }
        if (problems.length) {
            failures++;
            console.error(spec.name, fault, trace[fault - 1] || fault,
                problems);
        }
        if (!err || !budget || spec.reject || typeof (fault) !== 'number') {
            done(null, trace);
            return;
        }

        // Retry only the saved budget against the surviving VM. Never
        // replay a completed add or destroy. This must be non-destructive.
        retries++;
        var before = JSON.stringify(devices);
        var inventory = JSON.stringify(volumes);
        original.flexible_disk_size = budget;
        original.disks = Object.keys(devices).map(function (device) {
            var name = device.slice('/dev/zvol/rdsk/'.length);
            return {path: device, zfs_filesystem: name, model: 'virtio',
                size: volumes[name].volsize / mib};
        });
        payload = {flexible_disk_size: budget};
        api.update(uuid, payload, {log: log}, function (retryErr) {
            assert.ifError(retryErr);
            assert.equal(JSON.stringify(devices), before);
            assert.equal(JSON.stringify(volumes), inventory);
            done(null, trace);
        });
    });
}

var cases = [];
function add(name, start, payload, expected, extra) {
    cases.push({name: name, start: start, payload: payload, expected: expected,
        extra: extra || []});
}
add('replace', 192, {remove_disks: [prefix + 1],
    add_disks: [ {size: 64, model: 'virtio'} ]}, 192);
add('concurrent', 512, {update_disks: [ {path: prefix + 0, size: 160} ]},
    224, ['concurrent growth', 'growth during dry run']);
add('independent', 512, {remove_disks: [prefix + 1],
    update_disks: [ {path: prefix + 0, size: 160, refreservation: 1} ]},
    160, ['refreservation disk0']);

add('multiple replacements', 192, {
    remove_disks: [prefix + 0, prefix + 1],
    add_disks: [ {size: 96, model: 'virtio'}, {size: 96, model: 'virtio'} ]
}, 192);
['1\t-', '0\tzones/clone'].forEach(function (blocker) {
    cases.push({name: 'snapshot ' + blocker, start: 192, blocker: blocker,
        payload: {remove_disks: [prefix + 1]}, reject: true});
});

// Keep the expected inventory independent of the production projection.
var actions = {
    alias: [ {alias: 'changed'}, 192],
    quota: [ {quota: 2}, 192],
    add: [ {add_disks: [ {size: 32, model: 'virtio'} ]}, 224],
    remove: [ {remove_disks: [prefix + 1]}, 128],
    grow: [ {update_disks: [ {path: prefix + 0, size: 160} ]}, 224],
    shrink: [ {update_disks: [ {path: prefix + 1, size: 32,
        dangerous_allow_shrink: true} ]}, 160],
    replace: [ {remove_disks: [prefix + 1],
        add_disks: [ {size: 96, model: 'virtio'} ]}, 224],
    reclaim: [ {remove_disks: [prefix + 1],
        update_disks: [ {path: prefix + 0, size: 240} ]}, 240],
    mixed: [ {add_disks: [ {size: 32, model: 'virtio'} ],
        update_disks: [ {path: prefix + 1, size: 32,
            dangerous_allow_shrink: true} ]}, 192]
};
Object.keys(actions).forEach(function (op) {
    [0, 8].forEach(function (snap) {
        [false, true].forEach(function (custom) {
            [undefined, 256, 320, 224, 0].forEach(function (limit) {
                var payload = copy(actions[op][0]);
                var expected = actions[op][1] + snap;
                if (limit !== undefined) {
                    payload.flexible_disk_size = limit;
                }
                if (custom && payload.update_disks) {
                    payload.update_disks[0].refreservation = 1;
                }
                cases.push({
                    name: [op, String(limit), snap, custom].join('/'),
                    start: 256, snap: snap, custom: custom, payload: payload,
                    expected: expected, reject: limit > 0 && expected > limit
                });
            });
        });
    });
});

async.forEachSeries(cases, function (spec, next) {
    run(spec, null, function (_, trace) {
        if (summary || spec.reject) {
            next();
            return;
        }
        var faults = trace.map(function (label, i) { return i + 1; });
        faults = faults.concat(spec.extra || []);
        async.forEachSeries(faults, function (fault, cb) {
            setImmediate(function () { run(spec, fault, cb); });
        }, next);
    });
}, function () {
    if (summary) {
        return;
    }
    console.log(cases.length + ' cases, ' + total + ' runs, ' + failures
        + ' failures, ' + retries + ' budget retries');
    if (failures) {
        process.exitCode = 1;
    }
});
