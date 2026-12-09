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
# sets the system up from an answer file built from instance metadata, and on
# the boot after that it stores the launch key pair's public key in /usbkey.
# "network" runs after network/physical and puts the prefixes delegated to the
# instance's network interface on an etherstub for zones.
#

set -o xtrace

. /lib/svc/share/smf_include.sh

export PATH=/usr/sbin:/usr/bin:/sbin

IMDS=http://169.254.169.254/latest
IMDS_ADDR=169.254.169.254/32
IMDS_ADDR6=fd00:ec2::254/128
ANSWERS=/etc/svc/volatile/ec2-answers.json
NAT_RULES=/etc/svc/volatile/ec2-zones.ipnat
USBKEY=/usbkey
KEYFILE=authorized_keys
STAMP=$USBKEY/ec2-instance-id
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
    [[ $(smbios -t 1 | awk -F': ' '/Manufacturer:/ { print $2 }') == \
        "Amazon EC2" ]]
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

# An IPv4 network in CIDR form with no host bits set.
function valid_cidr
{
    local re='^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$'
    local a b c d len n

    [[ $1 =~ $re ]] || return 1
    a=$((10#${BASH_REMATCH[1]})) b=$((10#${BASH_REMATCH[2]}))
    c=$((10#${BASH_REMATCH[3]})) d=$((10#${BASH_REMATCH[4]}))
    len=$((10#${BASH_REMATCH[5]}))
    (( a <= 255 && b <= 255 && c <= 255 && d <= 255 )) || return 1
    (( len >= 8 && len <= 30 )) || return 1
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
    for ((i = 0; i < 30 && ${#TOKEN} == 0; i++)); do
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
    BORROWED=false
}

#
# Replaces root's key with the launch key pair's.  The old key goes first, so
# that an instance made from another instance's pool never keeps that one's
# key, whatever happens next.  The stamp is written only on a definite answer
# from the metadata service.
#
function update_key
{
    local id=$1
    local key rc file

    file=$(nawk -F= '$1 == "root_authorized_keys_file" { print $2 }' \
        $USBKEY/config)
    if [[ -n $file && $file != "$KEYFILE" ]]; then
        echo "$id" > $STAMP
        return
    fi
    rm -f $USBKEY/config.inc/$KEYFILE

    if ! link_up; then
        warn "no metadata service; root has no ssh key until the next boot"
        return 0
    fi
    key=$(imds_get meta-data/public-keys/0/openssh-key)
    rc=$?
    if (( rc == ENOKEY )); then
        warn "instance has no key pair; root cannot log in over ssh"
        echo "$id" > $STAMP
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
    echo "$id" > $STAMP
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

#
# The setup script traces the generated root password into its log, which
# setup then copies to the pool.
#
function scrub_setup_log
{
    local log=/var/log/prompt-config.log

    [[ -f $log ]] || return 0
    (umask 077; sed -e 's/[0-9a-f]\{48\}/<redacted>/g' $log > $log.ec2) &&
        mv $log.ec2 $log
}

function setup
{
    local id=$(instance_id)
    local mac

    trap link_down EXIT

    if ! valid_id "$id"; then
        warn "no instance ID in SMBIOS; leaving setup alone"
        return 0
    fi

    if [[ -f $USBKEY/config ]]; then
        if [[ ! -f $USBKEY/shadow || ! -d $USBKEY/ssh ]]; then
            warn "an earlier setup did not finish; not installing a key"
            return 0
        fi
        [[ -f $STAMP && $(<$STAMP) == "$id" ]] && return 0
        [[ -f $STAMP ]] || scrub_setup_log ||
            warn "could not remove the root password from the setup log"
        update_key "$id" || warn "could not store root's ssh key"
        link_down
        return 0
    fi

    # A pool with no configuration is a setup that stopped part way.
    if zpool list -Ho name zones >/dev/null 2>&1; then
        warn "a zones pool exists but the system is not set up;" \
            "leaving setup to the console"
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

    # Reboots when it succeeds.
    /smartdc/lib/sdc-on-tty -d /dev/console \
        /smartdc/lib/smartos_prompt_config.sh -f $ANSWERS $USBKEY
    rm -f $ANSWERS
    warn "unattended setup did not finish"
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
# A zone must not read the host's instance metadata or credentials.  The rules
# go first in the list, and in the files that an ipfilter restart reads.
#
function block_imds
{
    local rule="block in quick on $VPC_GW from any to $IMDS_ADDR"
    local rule6="block in quick on $VPC_GW from any to $IMDS_ADDR6"

    ipf -V | grep -q 'Running: yes' || ipf -E || return 1

    # ipfstat prints "any" as ::/0 for IPv6.
    local have="^block in quick on $VPC_GW from .* to"

    ipfstat -i 2>/dev/null | grep -q "$have $IMDS_ADDR\$" ||
        echo "@0 $rule" | ipf -f - || return 1
    ipfstat -6 -i 2>/dev/null | grep -q "$have $IMDS_ADDR6\$" ||
        echo "@0 $rule6" | ipf -6 -f - || return 1
    ipfstat -i | grep -q "$have $IMDS_ADDR\$" || return 1
    ipfstat -6 -i | grep -q "$have $IMDS_ADDR6\$" || return 1

    grep -q "^$rule\$" /etc/ipf/ipf.conf 2>/dev/null ||
        echo "$rule" >> /etc/ipf/ipf.conf || return 1
    grep -q "^$rule6\$" /etc/ipf/ipf6.conf 2>/dev/null ||
        echo "$rule6" >> /etc/ipf/ipf6.conf || return 1
}

# Takes down what an earlier run of "network" put up.
function network_reset
{
    local link=$1

    ipadm set-ifprop -t -p forwarding=off -m ipv4 $link
    if [[ -f $NAT_RULES ]]; then
        ipnat -rf $NAT_RULES
        rm -f $NAT_RULES
    fi
    ifconfig $VPC_GW unplumb 2>/dev/null
    return 0
}

function network
{
    local mac link prefixes cidrs prefix cidr gw mask rc first=true

    [[ -f $USBKEY/config ]] || return 0

    if ! imds_token || ! mac=$(imds_get meta-data/mac) ||
        ! valid_mac "$mac" || ! link=$(link_for_mac $mac); then
        warn "no metadata service; zone networking not changed"
        return 1
    fi
    prefixes=$(imds_get meta-data/network/interfaces/macs/$mac/ipv4-prefix)
    rc=$?
    if (( rc == ENOKEY )); then
        network_reset $link
        return 0
    fi
    cidrs=$(imds_get \
        meta-data/network/interfaces/macs/$mac/vpc-ipv4-cidr-blocks) || rc=1
    if (( rc != 0 )); then
        warn "could not read the delegated prefixes; zone networking" \
            "not changed"
        return 1
    fi
    for cidr in $prefixes $cidrs; do
        if ! valid_cidr $cidr; then
            warn "bad network \"$cidr\" from the metadata service"
            return 1
        fi
    done

    network_reset $link

    nictagadm exists $VPC_TAG >/dev/null 2>&1 ||
        nictagadm add -l $VPC_TAG || return 1
    dladm show-vnic $VPC_GW >/dev/null 2>&1 ||
        dladm create-vnic -t -l $VPC_TAG $VPC_GW || return 1
    if [[ $(dladm show-vnic -po over $VPC_GW) != "$VPC_TAG" ]]; then
        warn "$VPC_GW is not on $VPC_TAG"
        return 1
    fi
    ifconfig $VPC_GW plumb || return 1

    # Nothing is forwarded until this is in place.
    if ! block_imds; then
        warn "could not block the metadata service from zones"
        ifconfig $VPC_GW unplumb
        return 1
    fi

    #
    # Addresses in a prefix have no public address of their own, so traffic
    # that leaves the VPC takes the host's.  The first rule to match wins.
    #
    for prefix in $prefixes; do
        read -r gw mask <<< "$(prefix_gateway $prefix)"
        if $first; then
            ifconfig $VPC_GW inet $gw netmask $mask up >&2 || return 1
            first=false
        else
            ifconfig $VPC_GW addif $gw netmask $mask up >&2 || return 1
        fi
        for cidr in $cidrs; do
            echo "map $link from $prefix to $cidr -> 0/0"
        done
        echo "map $link from $prefix to any -> 0/32 portmap tcp/udp auto"
        echo "map $link from $prefix to any -> 0/32"
    done > $NAT_RULES
    if ! ipnat -f $NAT_RULES; then
        network_reset $link
        return 1
    fi

    ipadm set-ifprop -t -p forwarding=on -m ipv4 $VPC_GW || return 1
    ipadm set-ifprop -t -p forwarding=on -m ipv4 $link || return 1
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
*)
    echo "Usage: $0 { setup | network }"
    exit $SMF_EXIT_ERR_FATAL
    ;;
esac

exit $SMF_EXIT_OK
