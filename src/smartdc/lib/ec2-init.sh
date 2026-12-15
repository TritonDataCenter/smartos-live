#!/usr/bin/bash
#
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Copyright 2026 Edgecast Cloud LLC.
#

#
# SmartOS on Amazon EC2.  "setup" runs before smartdc/config: on first boot it
# creates the zones pool and sets the system up from an answer file built from
# instance metadata, and on the boot after that it stores the launch key pair's
# public key in /usbkey.  "network" runs after network/physical and puts the
# prefixes delegated to the instance's network interface on an etherstub for
# zones; "network-stop" takes that down again.
#
# Only a pool that "setup" created is managed.  A system set up by hand is
# left alone unless the pool is given the property smartdc:ec2-init=managed.
#

set -o xtrace

. /lib/svc/share/smf_include.sh

export PATH=/usr/sbin:/usr/bin:/sbin
export LC_ALL=C

IMDS=http://169.254.169.254/latest
IMDS_ADDR=169.254.169.254/32
IMDS_ADDR6=fd00:ec2::254/128
ANSWERS=/etc/svc/volatile/ec2-answers.json
NAT_RULES=/etc/svc/volatile/ec2-zones.ipnat
FWD_LINK=/etc/svc/volatile/ec2-zones.link
GW_OURS=/etc/svc/volatile/ec2-zones.gw
POOL_NEW=/etc/svc/volatile/ec2-pool.new
USBKEY=/usbkey
KEYFILE=authorized_keys
STAMP=$USBKEY/ec2-instance-id
POOL=zones
POOL_PROP=smartdc:ec2-init
POOL_ID_PROP=smartdc:ec2-instance
EBS_PRODUCT='Elastic Block Store'
VPC_TAG=vpc0
VPC_GW=vpcgw0

# imds_get returns this when the metadata service says the key does not exist.
readonly ENOKEY=2

TOKEN=
LINK=
BORROWED=false

function warn
{
    echo "ec2-init: $*" | tee /dev/console >&2
}

function on_ec2
{
    /bin/bootparams | grep -q '^smartos=true' || return 1
    /bin/bootparams | grep -q '^noimport=true' && return 1
    [[ $(smbios -t 1 | awk -F': ' '/Manufacturer:/ { print $2 }') == \
        "Amazon EC2" ]]
}

function managed
{
    [[ $(zfs get -Ho value $POOL_PROP $POOL 2>/dev/null) == managed ]]
}

# The instance ID is the baseboard asset tag, so no network is needed for it.
function instance_id
{
    smbios -t 2 | awk '/Asset Tag:/ { print $3 }'
}

function valid_id
{
    [[ $1 =~ ^i-[0-9a-f]{8,32}$ ]]
}

function valid_mac
{
    [[ $1 =~ ^([0-9a-f]{2}:){5}[0-9a-f]{2}$ ]]
}

function valid_key
{
    local re='^(ssh-(rsa|ed25519)|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [[:print:]]*)?$'

    [[ $1 != *$'\n'* && $1 =~ $re ]]
}

#
# An IPv4 network in CIDR form, written without leading zeros and with no
# host bits set.  With a second argument the prefix length must equal it.
#
function valid_cidr
{
    local o='(0|[1-9][0-9]{0,2})'
    local re="^$o\\.$o\\.$o\\.$o/([1-9][0-9]?)\$"
    local a b c d len n

    [[ $1 =~ $re ]] || return 1
    a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]}
    c=${BASH_REMATCH[3]} d=${BASH_REMATCH[4]}
    len=${BASH_REMATCH[5]}
    (( a <= 255 && b <= 255 && c <= 255 && d <= 255 )) || return 1
    (( len >= 8 && len <= 30 )) || return 1
    [[ -z $2 ]] || (( len == $2 )) || return 1
    n=$(( (a << 24) | (b << 16) | (c << 8) | d ))
    (( (n & ((1 << (32 - len)) - 1)) == 0 ))
}

function link_for_mac
{
    local want=$1 line addr o mac

    while read -r line; do
        addr=${line#*:}
        mac=
        for o in ${addr//\\:/ }; do
            mac+=$(printf '%02x:' 0x$o)
        done
        if [[ ${mac%:} == "$want" ]]; then
            echo "${line%%:*}"
            return 0
        fi
    done < <(dladm show-phys -pmo link,address)
    return 1
}

# The session token must not reach the service log.
function imds_token
{
    local i

    set +o xtrace
    TOKEN=
    for ((i = 0; i < 10 && ${#TOKEN} == 0; i++)); do
        (( i == 0 )) || sleep 2
        TOKEN=$(curl -sf -m 5 --noproxy '*' -X PUT \
            -H 'X-aws-ec2-metadata-token-ttl-seconds: 300' \
            $IMDS/api/token)
    done
    i=${#TOKEN}
    set -o xtrace
    (( i > 0 ))
}

function imds_get
{
    local out rc

    set +o xtrace
    out=$(curl -s -m 5 --noproxy '*' -w '\n%{http_code}' \
        -H "X-aws-ec2-metadata-token: $TOKEN" "$IMDS/$1")
    rc=$?
    set -o xtrace
    (( rc == 0 )) || return 1
    case ${out##*$'\n'} in
    200)    printf '%s\n' "${out%$'\n'*}";;
    404)    return $ENOKEY;;
    *)      return 1;;
    esac
}

#
# smartdc/config runs before network/physical, so "setup" has no network of
# its own and borrows a DHCP lease for as long as it talks to the metadata
# service.  A link that is already plumbed belongs to someone else: this
# service was restarted on a running system.
#
function link_up
{
    LINK=$(dladm show-phys -po link | grep '^ena' | head -1)
    [[ -n $LINK ]] || return 1
    if ! ifconfig $LINK >/dev/null 2>&1; then
        ifconfig $LINK plumb || return 1
        BORROWED=true
        ifconfig $LINK dhcp wait 60 || return 1
    fi
    imds_token
}

function link_down
{
    $BORROWED || return 0
    ifconfig $LINK dhcp release 2>/dev/null
    ifconfig $LINK unplumb 2>/dev/null
    ifconfig $LINK >/dev/null 2>&1 || BORROWED=false
}

# Prints the bytes at an offset of a disk as hex digits.
function disk_bytes
{
    local off=$2 len=$3 out

    out=$(dd if=/dev/rdsk/${1}p0 bs=512 skip=$((off / 512)) \
        count=$(((off % 512 + len + 511) / 512)) 2>/dev/null |
        od -An -v -tx1 -j $((off % 512)) -N $len | tr -d ' \n')
    (( ${#out} == len * 2 )) || return 1
    echo "$out"
}

#
# True if the disk carries a partition table or a file system that
# "zpool create" does not know to look for, or cannot be read.  Each entry
# is an offset and the bytes expected there: MBR, GPT, XFS, LUKS, ext2/3/4,
# LVM2, btrfs.
#
function disk_in_use
{
    local d=$1 sig want got

    for sig in 510:55aa 512:4546492050415254 0:58465342 0:4c554b53 \
        1080:53ef 536:4c564d3220303031 65600:5f42485266535f4d; do
        want=${sig#*:}
        got=$(disk_bytes $d ${sig%:*} $((${#want} / 2))) || return 0
        [[ $got == "$want" ]] && return 0
    done
    return 1
}

#
# Prints the diskinfo line of the one disk the pool may be created on: the
# only EBS volume besides the boot disk.  Instance store disks do not survive
# a stop, and with a choice of volumes the choice is not ours to make.
#
function pool_disk
{
    local line disk disks found= n=0

    disks=$(diskinfo -Hp) && [[ -n $disks ]] || return 1
    while IFS= read -r line; do
        [[ $line == *"$EBS_PRODUCT"* ]] || continue
        disk=$(echo "$line" | awk '{ print $2 }')
        fstyp -v /dev/dsk/${disk}s2 2>/dev/null |
            grep -q '^Volume Label: SMARTOSBOOT' && continue
        found=$line
        (( n++ ))
    done <<< "$disks"
    (( n == 1 )) || return 1
    echo "$found"
}

#
# Without -f, mkzpool refuses a disk that ZFS can see is in use.  Setup skips
# pool creation when the pool exists.
#
function create_pool
{
    local line=$1 id=$2
    local disk

    disk=$(echo "$line" | awk '{ print $2 }')
    if disk_in_use $disk; then
        warn "$disk is not empty"
        return 1
    fi
    echo "$line" > /etc/svc/volatile/ec2-pool.disks &&
        disklayout -f /etc/svc/volatile/ec2-pool.disks single \
        > /etc/svc/volatile/ec2-pool.json &&
        mkzpool $POOL /etc/svc/volatile/ec2-pool.json &&
        touch $POOL_NEW &&
        zfs set atime=off $POOL &&
        zfs set $POOL_ID_PROP=$id $POOL &&
        zfs set $POOL_PROP=managed $POOL
}

# Removes the pool that create_pool made in this boot, so that setup can run
# again from the start.
function destroy_new_pool
{
    [[ -f $POOL_NEW && ! -f $USBKEY/config ]] || return 0
    swap -d /dev/zvol/dsk/$POOL/swap 2>/dev/null
    umount $USBKEY 2>/dev/null
    zpool destroy -f $POOL && rm -f $POOL_NEW
}

# Sets root's password to a random value that is not kept anywhere.
function reset_root_password
{
    local pw hash rc

    set +o xtrace
    pw=$(openssl rand -hex 24)
    hash=
    (( ${#pw} == 48 )) && hash=$(/usr/lib/cryptpass "$pw") || hash=
    pw=
    rc=1
    # /etc/shadow is this file, mounted over; it must be written in place.
    if [[ $hash == \$* ]] && sed -e "s|^root:[^:]*:|root:${hash}:|" \
        $USBKEY/shadow > $USBKEY/shadow.ec2; then
        cat $USBKEY/shadow.ec2 > $USBKEY/shadow
        rc=$?
    fi
    rm -f $USBKEY/shadow.ec2
    set -o xtrace
    return $rc
}

#
# The instance was made from another instance's pool.  Nothing that
# identified the old one may carry over: the ssh service makes new host keys
# when there are none.  None of this needs the network.
#
function new_identity
{
    local old=$1 id=$2

    rm -f /var/ssh/ssh_host_*
    [[ -z $(ls /var/ssh/ssh_host_* 2>/dev/null) ]] || return 1
    reset_root_password || return 1
    (umask 077; sed -e "s/^hostname=$old\$/hostname=$id/" $USBKEY/config \
        > $USBKEY/config.ec2) && mv $USBKEY/config.ec2 $USBKEY/config
}

function set_admin_nic
{
    (umask 077; sed -e "s/^admin_nic=.*/admin_nic=$1/" $USBKEY/config \
        > $USBKEY/config.ec2) && mv $USBKEY/config.ec2 $USBKEY/config
}

#
# Replaces root's key with the launch key pair's.  The old key goes first, so
# that an instance made from another instance's pool never keeps that one's
# key, whatever happens next.  The stamp is written only on a definite answer
# from the metadata service.
#
function update_key
{
    local id=$1 cloned=$2
    local key rc file mac

    file=$(nawk -F= '$1 == "root_authorized_keys_file" { print $2 }' \
        $USBKEY/config)
    if [[ -z $file || $file == "$KEYFILE" ]]; then
        rm -f $USBKEY/config.inc/$KEYFILE
        if [[ -e $USBKEY/config.inc/$KEYFILE ]]; then
            warn "could not remove the old ssh key"
            return 1
        fi
    fi

    if ! link_up; then
        warn "no metadata service; root has no ssh key until the next boot"
        return 0
    fi
    if $cloned; then
        if ! mac=$(imds_get meta-data/mac) || ! valid_mac "$mac" ||
            ! set_admin_nic "$mac"; then
            warn "could not set the admin NIC for this instance"
            return 1
        fi
    fi
    if [[ -n $file && $file != "$KEYFILE" ]]; then
        zfs set $POOL_ID_PROP=$id $POOL && echo "$id" > $STAMP
        return
    fi

    key=$(imds_get meta-data/public-keys/0/openssh-key)
    rc=$?
    if (( rc == ENOKEY )); then
        warn "instance has no key pair; root cannot log in over ssh"
        zfs set $POOL_ID_PROP=$id $POOL && echo "$id" > $STAMP
        return
    fi
    if (( rc != 0 )) || ! valid_key "$key"; then
        warn "could not read the key pair; root has no ssh key until" \
            "the next boot"
        return 0
    fi

    mkdir -p $USBKEY/config.inc &&
        (umask 077; printf '%s\n' "$key" > $USBKEY/config.inc/$KEYFILE.new) &&
        mv $USBKEY/config.inc/$KEYFILE.new $USBKEY/config.inc/$KEYFILE ||
        return 1
    if [[ -z $file ]]; then
        echo "root_authorized_keys_file=$KEYFILE" >> $USBKEY/config ||
            return 1
    fi
    zfs set $POOL_ID_PROP=$id $POOL && echo "$id" > $STAMP
}

# sshd uses the first value it reads for each of these.
function harden_sshd
{
    local conf=/etc/ssh/sshd_config
    local re='^[[:space:]]*(PermitRootLogin|PasswordAuthentication|KbdInteractiveAuthentication)[[:space:]]'

    {
        echo 'PermitRootLogin prohibit-password'
        echo 'PasswordAuthentication no'
        echo 'KbdInteractiveAuthentication no'
        egrep -v "$re" $conf
    } > $conf.ec2 && mv $conf.ec2 $conf
}

function write_answers
{
    local mac=$1 id=$2
    local pw rc

    set +o xtrace
    pw=$(openssl rand -hex 24)
    if (( ${#pw} != 48 )); then
        set -o xtrace
        return 1
    fi
    (umask 077; cat > $ANSWERS <<ANSWERS
{
  "config_console": "ec2",
  "unattended": "true",
  "skip_instructions": "true",
  "simple_headers": "true",
  "admin_nic": "$mac",
  "admin_ip": "dhcp",
  "headnode_default_gateway": "none",
  "dns_resolver1": "169.254.169.253",
  "dns_resolver2": "169.254.169.253",
  "dns_search": "ec2.internal",
  "ntp_host": "169.254.169.123",
  "skip_ntp_check": "true",
  "zpool_layout": "default",
  "zpool_confirm_layout": "yes",
  "bootpool": "none",
  "install_pkgsrc": "n",
  "root_password": "$pw",
  "hostname": "$id",
  "skip_final_summary": "true",
  "skip_final_confirm": "true"
}
ANSWERS
    )
    rc=$?
    set -o xtrace
    return $rc
}

function first_boot
{
    local id=$1
    local mac disk

    if ! disk=$(pool_disk); then
        warn "need exactly one EBS volume besides the boot disk for the" \
            "$POOL pool; leaving setup to the console"
        return 0
    fi
    if ! link_up || ! mac=$(imds_get meta-data/mac) || ! valid_mac "$mac"; then
        link_down
        warn "no metadata service; leaving setup to the console"
        return 0
    fi
    link_down

    # The copy of /etc/ssh that setup saves to /usbkey inherits this.
    if ! harden_sshd || ! write_answers "$mac" "$id"; then
        rm -f $ANSWERS
        warn "could not prepare unattended setup; leaving it to the console"
        return 0
    fi
    if ! create_pool "$disk" "$id"; then
        rm -f $ANSWERS
        destroy_new_pool
        warn "could not create the $POOL pool; leaving setup to the console"
        return 0
    fi

    # Reboots when it succeeds.
    /smartdc/lib/sdc-on-tty -d /dev/console \
        /smartdc/lib/smartos_prompt_config.sh -f $ANSWERS $USBKEY
    rm -f $ANSWERS
    destroy_new_pool ||
        warn "could not remove the unfinished $POOL pool"
    warn "unattended setup did not finish; leaving it to the console"
}

function setup
{
    local id old cloned=false

    trap link_down EXIT

    id=$(instance_id)
    if ! valid_id "$id"; then
        warn "no instance ID in SMBIOS; leaving setup alone"
        return 0
    fi

    if [[ ! -f $USBKEY/config ]]; then
        # A pool with no configuration is a setup that stopped part way.
        if zpool list -Ho name $POOL >/dev/null 2>&1; then
            warn "a $POOL pool exists but the system is not set up;" \
                "leaving setup to the console"
            return 0
        fi
        first_boot "$id"
        return 0
    fi

    managed || return 0
    if [[ ! -f $USBKEY/shadow || ! -d $USBKEY/ssh ]]; then
        warn "an earlier setup did not finish; not installing a key"
        return 0
    fi
    # The pool remembers the instance it was created on.
    old=$(zfs get -Ho value $POOL_ID_PROP $POOL)
    if [[ -f $STAMP ]]; then
        old=$(<$STAMP)
        [[ $old == "$id" ]] && return 0
        cloned=true
    elif valid_id "$old" && [[ $old != "$id" ]]; then
        cloned=true
    fi
    if $cloned && ! new_identity "$old" "$id"; then
        warn "could not give this instance its own identity; ssh stays off"
        svcadm disable -t svc:/network/ssh:default
        return 0
    fi
    update_key "$id" $cloned || warn "could not store root's ssh key"
    link_down
    return 0
}

# Prints the address after the first one in a prefix, and its netmask.
function prefix_gateway
{
    local net=${1%/*} len=${1#*/}
    local a b c d n m

    IFS=. read -r a b c d <<< "$net"
    n=$(( ((a << 24) | (b << 16) | (c << 8) | d) + 1 ))
    m=$(( (0xffffffff << (32 - len)) & 0xffffffff ))
    printf '%d.%d.%d.%d %d.%d.%d.%d\n' \
        $((n >> 24)) $(((n >> 16) & 255)) $(((n >> 8) & 255)) $((n & 255)) \
        $((m >> 24)) $(((m >> 16) & 255)) $(((m >> 8) & 255)) $((m & 255))
}

#
# Puts one rule first in the active list and first in the file that an
# ipfilter restart reads.  $1 is -6 for IPv6.  ipfstat prints "any" as ::/0
# for IPv6.
#
function block_first
{
    local family=$1 addr=$2 conf=$3
    local rule="block in quick on $VPC_GW from any to $addr"
    local shown="block in quick on $VPC_GW from (any|::/0) to $addr"

    if ! ipfstat $family -i 2>/dev/null | head -1 | egrep -q "^$shown\$"; then
        echo "$rule" | ipf $family -rf - 2>/dev/null
        echo "@0 $rule" | ipf $family -f - || return 1
        ipfstat $family -i | head -1 | egrep -q "^$shown\$" || return 1
    fi
    if [[ $(head -1 $conf 2>/dev/null) != "$rule" ]]; then
        # grep fails when the file is missing or has no other line.
        { echo "$rule"; grep -v "^$rule\$" $conf 2>/dev/null; true; } \
            > $conf.ec2 && mv $conf.ec2 $conf || return 1
    fi
}

function ipf_running
{
    ipf -V | grep -q 'Running: yes'
}

# A zone must not read the host's instance metadata or credentials.
function block_imds
{
    block_first '' $IMDS_ADDR /etc/ipf/ipf.conf &&
        block_first -6 $IMDS_ADDR6 /etc/ipf/ipf6.conf
}

#
# Takes down what an earlier run of "network" put up.  Forwarding on the
# uplink is turned off only if "network" turned it on.
#
function network_reset
{
    local rc=0

    if [[ -f $FWD_LINK ]]; then
        ipadm set-ifprop -t -p forwarding=off -m ipv4 $(<$FWD_LINK) &&
            rm -f $FWD_LINK || rc=1
    fi
    # Stopping ipfilter takes the rules with it.
    if [[ -f $NAT_RULES ]]; then
        if ! ipf_running || ipnat -rf $NAT_RULES; then
            rm -f $NAT_RULES
        else
            rc=1
        fi
    fi
    if [[ -f $GW_OURS ]]; then
        if ifconfig $VPC_GW >/dev/null 2>&1; then
            ifconfig $VPC_GW unplumb || rc=1
        fi
        (( rc == 0 )) && rm -f $GW_OURS
    fi
    return $rc
}

function network
{
    local mac link prefixes cidrs prefix cidr gw mask rc first=true

    [[ -f $USBKEY/config ]] && managed || return 0

    if ! imds_token || ! mac=$(imds_get meta-data/mac) ||
        ! valid_mac "$mac" || ! link=$(link_for_mac $mac); then
        warn "no metadata service; zone networking not changed"
        return 1
    fi
    prefixes=$(imds_get meta-data/network/interfaces/macs/$mac/ipv4-prefix)
    rc=$?
    if (( rc == ENOKEY )); then
        network_reset
        return
    fi
    cidrs=$(imds_get \
        meta-data/network/interfaces/macs/$mac/vpc-ipv4-cidr-blocks) || rc=1
    if (( rc != 0 )) || [[ -z $prefixes || -z $cidrs ]]; then
        warn "could not read the delegated prefixes; zone networking" \
            "not changed"
        return 1
    fi
    for prefix in $prefixes; do
        valid_cidr $prefix 28 && continue
        warn "bad prefix \"$prefix\" from the metadata service"
        return 1
    done
    for cidr in $cidrs; do
        valid_cidr $cidr && continue
        warn "bad network \"$cidr\" from the metadata service"
        return 1
    done

    network_reset || return 1

    #
    # Without the packet filter there is no way to keep zones away from the
    # metadata service.  The service is restarted when ipfilter comes back.
    #
    if ! ipf_running; then
        warn "ipfilter is not running; zone networking stays down"
        return 0
    fi

    nictagadm exists $VPC_TAG >/dev/null 2>&1 ||
        nictagadm add -l $VPC_TAG || return 1
    dladm show-vnic $VPC_GW >/dev/null 2>&1 ||
        dladm create-vnic -t -l $VPC_TAG $VPC_GW || return 1
    if [[ $(dladm show-vnic -po over $VPC_GW) != "$VPC_TAG" ]]; then
        warn "$VPC_GW is not on $VPC_TAG"
        return 1
    fi
    if ifconfig $VPC_GW >/dev/null 2>&1; then
        warn "$VPC_GW is already in use"
        return 1
    fi
    touch $GW_OURS && ifconfig $VPC_GW plumb || return 1

    # Nothing is forwarded until this is in place.
    if ! block_imds; then
        warn "could not block the metadata service from zones"
        network_reset
        return 1
    fi

    #
    # Addresses in a prefix have no public address of their own, so traffic
    # that leaves the VPC takes the host's.  The first rule to match wins.
    #
    for prefix in $prefixes; do
        read -r gw mask <<< "$(prefix_gateway $prefix)"
        if $first; then
            ifconfig $VPC_GW inet $gw netmask $mask up >&2 || rc=1
            first=false
        else
            ifconfig $VPC_GW addif $gw netmask $mask up >&2 || rc=1
        fi
        for cidr in $cidrs; do
            echo "map $link from $prefix to $cidr -> 0/0"
        done
        echo "map $link from $prefix to any -> 0/32 portmap tcp/udp auto"
        echo "map $link from $prefix to any -> 0/32"
    done > $NAT_RULES
    if (( rc != 0 )) || ! ipnat -f $NAT_RULES; then
        network_reset
        return 1
    fi

    if ! ipadm set-ifprop -t -p forwarding=on -m ipv4 $VPC_GW; then
        network_reset
        return 1
    fi
    if [[ $(ipadm show-ifprop -p forwarding -m ipv4 -co current $link) \
        != on ]]; then
        echo $link > $FWD_LINK
        if ! ipadm set-ifprop -t -p forwarding=on -m ipv4 $link; then
            network_reset
            return 1
        fi
    fi
}

case "$1" in
setup)
    on_ec2 || exit $SMF_EXIT_OK
    setup
    ;;
network)
    on_ec2 || exit $SMF_EXIT_OK
    network || exit $SMF_EXIT_ERR_FATAL
    ;;
network-stop)
    network_reset || exit $SMF_EXIT_ERR_FATAL
    ;;
*)
    echo "Usage: $0 { setup | network | network-stop }"
    exit $SMF_EXIT_ERR_FATAL
    ;;
esac

exit $SMF_EXIT_OK
