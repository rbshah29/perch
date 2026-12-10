// Dev-only: the monitors.py catalog and one sample of every monitor (personal values replaced).
window.__MOCK_CATALOG = {"monitors": [{"id": "mounts", "group": "Disk & storage", "title": "Disk per mount", "desc": "Used space on every mounted disk."}, {"id": "inodes", "group": "Disk & storage", "title": "Inode usage", "desc": "A disk can run out of inodes while it still has free space."}, {"id": "diskio", "group": "Disk & storage", "title": "Disk I/O", "desc": "Read and write throughput and IOPS, with a short history."}, {"id": "iowait", "group": "Disk & storage", "title": "I/O wait", "desc": "CPU time spent waiting on disk. Explains 'slow but CPU is idle'."}, {"id": "disklat", "group": "Disk & storage", "title": "Disk latency", "desc": "Average time per read and write (await)."}, {"id": "diskfull", "group": "Disk & storage", "title": "Disk full forecast", "desc": "When / fills up at the current rate of growth."}, {"id": "net", "group": "Network", "title": "Bandwidth", "desc": "Download and upload speed across real interfaces."}, {"id": "neterr", "group": "Network", "title": "Packet errors & drops", "desc": "Errors and dropped packets per interface."}, {"id": "conns", "group": "Network", "title": "TCP connections", "desc": "Connections by state. Piling-up CLOSE_WAIT usually means an app bug."}, {"id": "listen", "group": "Network", "title": "Listening ports", "desc": "Every TCP port something on this machine is listening on."}, {"id": "ping", "group": "Network", "title": "Latency", "desc": "Connect time to the hosts you list in Monitor options."}, {"id": "topcpu", "group": "Processes", "title": "Top processes by CPU", "desc": "The three busiest processes right now."}, {"id": "topmem", "group": "Processes", "title": "Top processes by memory", "desc": "The three largest processes by resident memory (RSS)."}, {"id": "procs", "group": "Processes", "title": "Processes & threads", "desc": "Process and thread counts, zombies included."}, {"id": "fds", "group": "Processes", "title": "Open files", "desc": "File handles in use against the system limit."}, {"id": "load3", "group": "System health", "title": "Load 1 / 5 / 15", "desc": "Load averages compared with your core count."}, {"id": "swap", "group": "System health", "title": "Swap activity", "desc": "Swap used, and pages swapped in and out per second."}, {"id": "oom", "group": "System health", "title": "OOM kills", "desc": "Processes the kernel killed for lack of memory."}, {"id": "ctxt", "group": "System health", "title": "Context switches & interrupts", "desc": "Kernel scheduling activity per second."}, {"id": "boot", "group": "System health", "title": "Last reboot", "desc": "When this machine last started."}, {"id": "temps", "group": "System health", "title": "All temperatures", "desc": "Every temperature sensor: CPU, NVMe, Wi-Fi and more."}, {"id": "fans", "group": "System health", "title": "Fan speed", "desc": "Fan speeds from the hardware sensors."}, {"id": "entropy", "group": "System health", "title": "Entropy pool", "desc": "Random-number entropy available to the kernel."}, {"id": "failedunits", "group": "Logs & events", "title": "Failed systemd units", "desc": "Services that failed, system and user."}, {"id": "journalerr", "group": "Logs & events", "title": "Journal errors (1 h)", "desc": "Error-level log lines in the last hour, with the latest ones."}, {"id": "authfail", "group": "Logs & events", "title": "Failed logins (24 h)", "desc": "Failed password and authentication attempts."}, {"id": "updates", "group": "Security & maintenance", "title": "Pending updates", "desc": "Package updates waiting, security updates counted apart."}, {"id": "reboot", "group": "Security & maintenance", "title": "Reboot required", "desc": "Whether an update needs a restart to take effect."}, {"id": "users", "group": "Security & maintenance", "title": "Logged-in users", "desc": "Who is signed in, and where."}, {"id": "certs", "group": "Security & maintenance", "title": "Certificate expiry", "desc": "Days until the TLS certificates of your hosts expire."}, {"id": "ntp", "group": "Security & maintenance", "title": "Time sync", "desc": "Whether the clock is synchronised over NTP."}, {"id": "containers", "group": "Containers", "title": "Container resources", "desc": "CPU and memory of each running Docker container."}, {"id": "endpoints", "group": "Quality of life", "title": "Health checks", "desc": "HTTP status and response time of the URLs you list."}, {"id": "commands", "group": "Quality of life", "title": "Command output", "desc": "Your own commands' output, for app or business metrics."}], "unavailable": [{"title": "SMART disk health", "why": "needs root to read the drive"}, {"title": "Request rate, errors, latency, queue depth, DB pool, cache hit ratio", "why": "app-specific: expose them on an HTTP endpoint (Health checks) or a command (Command output)"}, {"title": "cgroup limits vs usage", "why": "per-app: use Container resources for Docker containers"}]};
window.__MOCK_METRICS = {
"mounts": {
"title": "Disk per mount",
"value": "2 disks",
"level": "",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "/",
"value": "68% \u00b7 253.3 GB free",
"level": ""
},
{
"label": "/boot",
"value": "13% \u00b7 1.7 GB free",
"level": ""
}
],
"note": null,
"pending": false
},
"inodes": {
"title": "Inode usage",
"value": "13%",
"level": "",
"sub": null,
"bar": 12.7,
"spark": null,
"rows": [
{
"label": "/",
"value": "13%",
"level": ""
},
{
"label": "/boot",
"value": "0%",
"level": ""
}
],
"note": null,
"pending": false
},
"diskio": {
"title": "Disk I/O",
"value": "268.8 KB/s",
"level": "",
"sub": "Read 34.7 KB/s \u00b7 Write 234.1 KB/s \u00b7 14 IOPS",
"bar": null,
"spark": [
100.0
],
"rows": null,
"note": null,
"pending": false
},
"iowait": {
"title": "I/O wait",
"value": "0.1%",
"level": "",
"sub": "Share of CPU time waiting on disk",
"bar": null,
"spark": [
100.0
],
"rows": null,
"note": null,
"pending": false
},
"disklat": {
"title": "Disk latency",
"value": "0.8 ms",
"level": "",
"sub": "Read 0.8 ms \u00b7 Write 0.7 ms per I/O",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"diskfull": {
"title": "Disk full forecast",
"value": "Learning\u2026",
"level": "",
"sub": "Needs 10 minutes of samples (0 so far)",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"net": {
"title": "Bandwidth",
"value": "\u2193 83.1 KB/s",
"level": "",
"sub": "\u2191 13.6 KB/s \u00b7 enp0s31f6, wlp0s20f3",
"bar": null,
"spark": [
100.0
],
"rows": null,
"note": null,
"pending": false
},
"neterr": {
"title": "Packet errors & drops",
"value": "0/s",
"level": "",
"sub": "New errors and drops (totals since boot below)",
"bar": null,
"spark": null,
"rows": [
{
"label": "enp0s31f6",
"value": "0 err \u00b7 0 drop",
"level": ""
},
{
"label": "wlp0s20f3",
"value": "0 err \u00b7 6 drop",
"level": ""
}
],
"note": null,
"pending": false
},
"conns": {
"title": "TCP connections",
"value": "62",
"level": "",
"sub": "established",
"bar": null,
"spark": null,
"rows": [
{
"label": "Established",
"value": "62",
"level": ""
},
{
"label": "Time Wait",
"value": "151",
"level": ""
},
{
"label": "Close Wait",
"value": "0",
"level": ""
},
{
"label": "Listen",
"value": "54",
"level": ""
}
],
"note": null,
"pending": false
},
"listen": {
"title": "Listening ports",
"value": "44",
"level": "",
"sub": "53, 631, 2377, 3306, 3317, 3318, 5031, 5037, 5554, 5555, 5939, 6402, 7946, 8010, 8190, 8554, 8765, 9100, 11434, 33060, 33149, 34653, 35013, 35805 \u2026",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"ping": {
"title": "Latency",
"value": "7 ms",
"level": "",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "1.1.1.1:443",
"value": "7 ms",
"level": ""
}
],
"note": null,
"pending": false
},
"topcpu": {
"title": "Top processes by CPU",
"value": "100%",
"level": "",
"sub": "100% = one full core",
"bar": null,
"spark": null,
"rows": [
{
"label": "chrome (31984)",
"value": "100%",
"level": ""
},
{
"label": "terminator (7483)",
"value": "16%",
"level": ""
},
{
"label": "qemu-system-x86 (22181)",
"value": "15%",
"level": ""
}
],
"note": null,
"pending": false
},
"topmem": {
"title": "Top processes by memory",
"value": "4.8 GB",
"level": "",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "qemu-system-x86 (22181)",
"value": "4.8 GB",
"level": ""
},
{
"label": "java (22417)",
"value": "2.5 GB",
"level": ""
},
{
"label": "code (36945)",
"value": "926.5 MB",
"level": ""
}
],
"note": null,
"pending": false
},
"procs": {
"title": "Processes & threads",
"value": "596",
"level": "warn",
"sub": "processes",
"bar": null,
"spark": null,
"rows": [
{
"label": "Threads",
"value": "3742",
"level": ""
},
{
"label": "Running now",
"value": "3",
"level": ""
},
{
"label": "Blocked on I/O",
"value": "0",
"level": ""
},
{
"label": "Zombies",
"value": "3",
"level": "warn"
}
],
"note": "Zombie: chrome (32202), chrome (32203)",
"pending": false
},
"fds": {
"title": "Open files",
"value": "34,099",
"level": "",
"sub": "open handles \u00b7 no system limit \u00b7 per-process limit 1048576",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"load3": {
"title": "Load 1 / 5 / 15",
"value": "2.11 \u00b7 2.12 \u00b7 2.14",
"level": "",
"sub": "15% of 14 cores \u00b7 steady",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"swap": {
"title": "Swap activity",
"value": "4.9 GB / 8.6 GB",
"level": "",
"sub": "In 3 \u00b7 Out 0 pages/s",
"bar": 57.3,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"oom": {
"title": "OOM kills",
"value": "0",
"level": "",
"sub": "since boot \u00b7 0 since Perch started",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"ctxt": {
"title": "Context switches & interrupts",
"value": "13k/s",
"level": "",
"sub": "context switches \u00b7 11k/s interrupts",
"bar": null,
"spark": [
100.0
],
"rows": null,
"note": null,
"pending": false
},
"boot": {
"title": "Last reboot",
"value": "Dec 9, 18:51",
"level": "",
"sub": "up 16h 44m",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"temps": {
"title": "All temperatures",
"value": "81\u00b0C",
"level": "warn",
"sub": "hottest sensor",
"bar": null,
"spark": null,
"rows": [
{
"label": "coretemp Core 8",
"value": "81\u00b0C",
"level": "warn"
},
{
"label": "acpitz",
"value": "70\u00b0C",
"level": ""
},
{
"label": "thinkpad CPU",
"value": "70\u00b0C",
"level": ""
},
{
"label": "nvme Sensor 1",
"value": "43\u00b0C",
"level": ""
},
{
"label": "iwlwifi_1",
"value": "37\u00b0C",
"level": ""
}
],
"note": null,
"pending": false
},
"fans": {
"title": "Fan speed",
"value": "2200 RPM",
"level": "",
"sub": "fastest fan",
"bar": null,
"spark": null,
"rows": [
{
"label": "acpi_fan",
"value": "stopped",
"level": ""
},
{
"label": "thinkpad fan1",
"value": "2200 RPM",
"level": ""
},
{
"label": "thinkpad fan2",
"value": "2200 RPM",
"level": ""
}
],
"note": null,
"pending": false
},
"entropy": {
"title": "Entropy pool",
"value": "256 bits",
"level": "",
"sub": "Modern kernels keep this full; low values stall crypto",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"failedunits": {
"title": "Failed systemd units",
"value": "1",
"level": "warn",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "apport-autoreport.service",
"value": "system",
"level": "warn"
}
],
"note": null,
"pending": false
},
"journalerr": {
"title": "Journal errors (1 h)",
"value": "27",
"level": "warn",
"sub": "errors in the last hour, latest first",
"bar": null,
"spark": null,
"rows": [
{
"label": "gdm3[1892]",
"value": "GLib: Source ID 237 was not found when attempting to remove it",
"level": "warn"
},
{
"label": "kernel",
"value": "usb 3-2: device descriptor read/64, error -71",
"level": "warn"
}
],
"note": null,
"pending": false
},
"authfail": {
"title": "Failed logins (24 h)",
"value": "2",
"level": "",
"sub": "in the last 24 hours",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"updates": {
"title": "Pending updates",
"value": "11",
"level": "high",
"sub": "1 security update",
"bar": null,
"spark": null,
"rows": null,
"note": "Checked against apt's last refresh",
"pending": false
},
"reboot": {
"title": "Reboot required",
"value": "Yes",
"level": "warn",
"sub": "For libc6",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"users": {
"title": "Logged-in users",
"value": "2",
"level": "",
"sub": "2 sessions",
"bar": null,
"spark": null,
"rows": [
{
"label": "alex",
"value": "seat0 \u00b7 login screen",
"level": ""
},
{
"label": "sam",
"value": "tty2",
"level": ""
}
],
"note": null,
"pending": false
},
"certs": {
"title": "Certificate expiry",
"value": "48 days",
"level": "",
"sub": "until the first one expires",
"bar": null,
"spark": null,
"rows": [
{
"label": "github.com",
"value": "48 days",
"level": ""
}
],
"note": null,
"pending": false
},
"ntp": {
"title": "Time sync",
"value": "Synced",
"level": "",
"sub": "offset -14.465ms \u00b7 185.125.190.56 (ntp.ubuntu.com) \u00b7 Europe/Berlin",
"bar": null,
"spark": null,
"rows": null,
"note": null,
"pending": false
},
"containers": {
"title": "Container resources",
"value": "3",
"level": "",
"sub": "running",
"bar": null,
"spark": null,
"rows": [
{
"label": "web",
"value": "110.18% \u00b7 579.5MiB",
"level": "warn"
},
{
"label": "db",
"value": "0.01% \u00b7 41.03MiB",
"level": ""
},
{
"label": "cache",
"value": "0.02% \u00b7 6.2MiB",
"level": ""
}
],
"note": null,
"pending": false
},
"endpoints": {
"title": "Health checks",
"value": "0/1 up",
"level": "high",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "localhost:9/health",
"value": "down",
"level": "high"
}
],
"note": null,
"pending": false
},
"commands": {
"title": "Command output",
"value": null,
"level": "",
"sub": null,
"bar": null,
"spark": null,
"rows": [
{
"label": "Kernel",
"value": "7.0.0-44-generic",
"level": ""
}
],
"note": null,
"pending": false
}
};
