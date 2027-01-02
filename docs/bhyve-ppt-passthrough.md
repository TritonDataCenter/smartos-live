<!--
    This Source Code Form is subject to the terms of the Mozilla Public
    License, v. 2.0. If a copy of the MPL was not distributed with this
    file, You can obtain one at http://mozilla.org/MPL/2.0/.
-->

# PCI passthrough (ppt) to bhyve zones

This describes how to give a bhyve-branded zone direct access to a PCI device
on the host, using the `ppt` driver. The steps are the same for any PCI device
that the host can bind to `ppt`. Whether a particular device works in the guest
depends on the device and the guest driver, and is not covered here.

Angle-bracketed values such as `<vendor>,<device>` and `<zone>` are placeholders.
Replace them with the values for your system.

## Host prerequisites

- The platform must have VT-d (IOMMU) enabled. A working IOMMU logs
  `ACPI: DMAR` and `iommulib: Successfully registered NEXUS` at boot.
- Find the device and its vendor and device IDs:

  ```
  prtconf -D | grep -i <name>
  ```

- Bind the device to the `ppt` driver:

  ```
  update_drv -a -i '"pci<vendor>,<device>"' ppt
  ```

  The alias is stored in `/etc/driver_aliases`, which is on the ramdisk root, so
  it does not survive a reboot. To make it persistent, run the same command from
  an SMF service in `/opt/custom` at boot.

- Check the binding:

  ```
  pptadm list
  ```

  The device is listed with a path such as `/pci@0,0/<bridge>/<device>@<n>`.
  `/dev/ppt<N>` is a symlink to the `:ppt` node under `/devices`.

## Zone configuration

The bhyve brand decides whether a zone device is a passthrough device or a disk
from the device's `model` property, and it reads the host node from `match`.

- `match` must be the full `/devices` path of the ppt node, with the `:ppt`
  suffix:

  ```
  /devices/<path to device node>:ppt
  ```

  The `/dev/ppt<N>` path and the `pptadm` path are both rejected with
  `invalid passthru match value`. zoneadmd requires a `/devices` prefix
  (`usr/src/cmd/zoneadmd/zoneadmd.c`, `resolve_device_match`).
- `model` must be `passthru`. Without it, the brand treats the device as a disk
  and fails with `unknown disk model`.
- `pci-slot` is the slot in the guest, for example `0:5:0`.

Add the device with the zone stopped:

```
zonecfg -z <zone> <<'EOF'
add device
set match=/devices/<path to device node>:ppt
add property (name=model,value="passthru")
add property (name=pci-slot,value="<bus>:<dev>:<func>")
end
commit
EOF
```

Leave `bhyve_extra_opts` empty. The brand adds `-S` (wire guest memory, which
passthrough requires) and `-s <slot>,passthru,/dev/ppt<N>` itself
(`usr/lib/brand/bhyve/zone/boot.c`, `add_ppt`).

Start the zone and confirm the argument list in the zone log contains
`passthru,/dev/ppt<N>`.

## Troubleshooting

- **The zone's bhyve exits shortly after start.** Look for
  `invalid passthru options` or `Device emulation initialization error` on the
  zone console. A common cause is a missing `/dev/ppt<N>` in the zone, which
  means the zonecfg device above was not added.
- **`PCI device at N is not using the ppt driver` or `Device busy`.** A stale
  vmm instance still holds the device. List `/dev/vmm`, then destroy the stale
  instance with `bhyvectl --destroy --vm=<name>`. Leave instances named
  `SYSbhyve-*` alone.
- **bhyve keeps running after SIGTERM.** bhyve handles SIGTERM as an ACPI power
  button. If the guest does not act on it, bhyve keeps running and keeps the
  device. Use `kill -9` on the bhyve process, then destroy the vmm instance if it
  remains.
- **The device cannot be reset when released.** ppt resets a device with
  function-level reset (FLR) when the device is released. If the device does not
  advertise FLR (PCIe DevCap bit 28 is 0), the reset is skipped. Check the
  capability on the host before assuming a clean release.

## Verification

On the host:

```
pptadm list
zonecfg -z <zone> info device
ls /dev/vmm              # only SYSbhyve-* while the zone is stopped
```

In the guest, check that the device is visible with `lspci -nn` and that its
driver loads.

## Tested environment

The steps above were tested once, on the following setup:

- Host: SmartOS, with an NVIDIA GK208 GPU (GeForce GT 630, PCI ID `10de:1284`).
- Zone: bhyve-branded, Ubuntu 22.04 guest (kernel 6.8), NVIDIA 470.256.02 driver.
- Result: the guest saw the GPU, and `nvidia-smi` reported it after a full stop
  and start of the zone.

No other device or guest was tested.
