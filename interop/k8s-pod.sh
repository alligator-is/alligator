#!/bin/sh
# Runs in the pods of interop/k8s-dht.ts, with the tools of node:24-alpine (busybox):
#
#   k8s-pod.sh give              control pod: answers one HTTP request with a file of /srv
#   k8s-pod.sh serve <program>…  a node: runs the driver, which reads commands from its stdin, and
#                                notes in /tmp/ctl the uptime of the machine at its start, when it
#                                runs and when it is ready and somebody has taken its entry
#   k8s-pod.sh ask <command>     gives the driver one command and prints its answer
#   k8s-pod.sh session           the same for every line of stdin; port 4199 of the pod does that.
#                                `times` gives the times that `serve` has noted
#   k8s-pod.sh ready             readiness probe: the node has contacts in the DHT
#   k8s-pod.sh bytes             counters of the pod: bytes of IP in and out, UDP packets in and
#                                out, TCP segments in and out, bytes of eth0 in and out
#   k8s-pod.sh searches <peer>…  looks for each peer; how many were found, the counters before and after
#
# `kubectl exec` and probes of the kind `exec` do not go over the network of the pod, port 4199 does.
d=/tmp/ctl
up() { cut -d' ' -f1 /proc/uptime; }
bytes() {
	awk '/^IpExt: [0-9]/ { i = $8; o = $9 }
		/^Udp: [0-9]/ { ui = $2; uo = $5 }
		/^Tcp: [0-9]/ { ti = $11; to = $12 }
		/eth0:/ { sub(/.*eth0:/, ""); ei = $1; eo = $9 }
		END { printf "%.0f %.0f %d %d %d %d %.0f %.0f\n", i, o, ui, uo, ti, to, ei, eo }' /proc/net/netstat /proc/net/snmp /proc/net/dev
}
ask() {
	exec 9>$d/lock
	flock 9
	printf '%s\n' "$*" >$d/in
	IFS= read -r line <$d/out
	exec 9>&-
	printf '%s\n' "$line"
}

what=$1
shift
case $what in
give)
	read -r _ path _
	# all of the request: with a rest unread the connection would be reset in the middle of the file
	while read -r header && [ ${#header} -gt 1 ]; do :; done
	printf 'HTTP/1.0 200 OK\r\n\r\n'
	cat "/srv$path"
	;;
serve)
	mkdir -p $d
	mkfifo $d/in $d/out
	# both ends stay open: neither the driver nor who asks it ever sees an end
	exec 3<>$d/in 4<>$d/out
	up >$d/start
	"$@" <&3 >&4 &
	driver=$!
	trap 'kill $driver; exit 0' TERM INT
	first=
	while [ -z "$first" ]; do
		read -r -t 1 first <&4
		kill -0 $driver 2>/dev/null || { wait $driver; exit $?; }
	done
	up >$d/running
	echo "$first" >$d/first
	nc -lk -p 4199 -e sh "$0" session &
	(
		until ask status | grep -q '^ready.* published=[1-9]'; do sleep 0.1; done
		up >$d/ready
	) &
	wait $driver
	;;
ask) ask "$@" ;;
session)
	while IFS= read -r l; do
		if [ "$l" = times ]; then echo $(cat $d/start $d/running $d/ready 2>/dev/null); else ask "$l"; fi
	done
	;;
ready) ask status | grep -q ^ready ;;
bytes) bytes ;;
searches)
	before=$(bytes)
	n=0
	for p in "$@"; do ask "lookup $p" | grep -q ^/ && n=$((n + 1)); done
	echo "$n $before $(bytes)"
	;;
esac
