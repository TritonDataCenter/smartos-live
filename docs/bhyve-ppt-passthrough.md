<!--
    This Source Code Form is subject to the terms of the Mozilla Public
    License, v. 2.0. If a copy of the MPL was not distributed with this
    file, You can obtain one at http://mozilla.org/MPL/2.0/.
-->

# PCI passthrough (ppt) of a GPU into a bhyve zone

This describes how to pass a PCI device, here an NVIDIA GPU, through to a
bhyve-branded zone on SmartOS. It was verified on a SmartOS host with an
NVIDIA GK208 (GeForce GT 630, `10de:1284`) and a Ubuntu 22.04 guest running
the NVIDIA 470 driver.

## Host prerequisites

- The platform must have VT-d (IOMMU) enabled. A working IOMMU logs
  `ACPI: DMAR` and `iommulib: Successfully registered NEXUS` at boot.
- Find the device:

  ```
  prtconf -D | grep -i nvidia
  ```

- Bind the device to the `ppt` driver:

  ```
  update_drv -a -i '"pci10de,1284"' ppt
  ```

  Replace `pci10de,1284` with the vendor and device ID of your device. The alias
  is stored in `/etc/driver_aliases`, which is on the ramdisk root, so it does
  not survive a reboot. To make it persistent, run the same command from an SMF
  service in `/opt/custom` at boot.

- Check the binding:

  ```
  pptadm list
  ```

  The device is listed with a path such as `/pci@0,0/pci8086,c01@1/display@0`.
  `/dev/ppt0` is a symlink to the `:ppt` node under `/devices`.

## Zone configuration

The bhyve brand decides whether a zone device is a passthrough device or a disk
from the device's `model` property, and it reads the host node from `match`.

- `match` must be the full `/devices` path of the ppt node, with the `:ppt`
  suffix. Example:

  ```
  /devices/pci@0,0/pci8086,c01@1/display@0:ppt
  ```

  The `/dev/ppt0` path and the `pptadm` path are both rejected with
  `invalid passthru match value`. zoneadmd requires a `/devices` prefix
  (`usr/src/cmd/zoneadmd/zoneadmd.c`, `resolve_device_match`).
- `model` must be `passthru`. Without it, the brand treats the device as a disk
  and fails with `unknown disk model`.
- `pci-slot` is the slot in the guest, for example `0:5:0`.

Add the device with the zone stopped:

```
zonecfg -z <zone> <<'EOF'
add device
set match=/devices/pci@0,0/pci8086,c01@1/display@0:ppt
add property (name=model,value="passthru")
add property (name=pci-slot,value="0:5:0")
end
commit
EOF
```

Leave `bhyve_extra_opts` empty. The brand adds `-S` (wire guest memory, which
passthrough requires) and `-s 5,passthru,/dev/ppt0` itself
(`usr/lib/brand/bhyve/zone/boot.c`, `add_ppt`).

Start the zone and confirm the argument list in the zone log contains
`passthru,/dev/ppt0`.

## Troubleshooting

- **The zone's bhyve exits about five seconds after start.** Look for
  `invalid passthru options` or `Device emulation initialization error` on the
  zone console. The cause is usually a missing `/dev/ppt0` in the zone, which
  means the zonecfg device above was not added.
- **`PCI device at N is not using the ppt driver` or `Device busy`.** A stale
  vmm instance still holds the device. List `/dev/vmm`, then destroy the stale
  instance with `bhyvectl --destroy --vm=<name>`. Instances named `SYSbhyve-*`
  belong to zoneadmd and should be left alone.
- **bhyve keeps running after SIGTERM.** bhyve handles SIGTERM as an ACPI power
  button. If the guest does not act on it, bhyve keeps running and keeps the
  device. Use `kill -9` on the bhyve process, then destroy the vmm instance if it
  remains.
- **Function-level reset is not available on some GPUs.** For example, GK208
  does not advertise FLR (PCIe DevCap bit 28 is 0), so `ppt_flr()` cannot reset
  it when the device is released. This is a
  property of the device, not a configuration error.

## Verification

On the host:

```
pptadm list
zonecfg -z <zone> info device
ls /dev/vmm              # only SYSbhyve-* while the zone is stopped
```

In the guest:

```
lspci -nn | grep -i nvidia
nvidia-smi
```
