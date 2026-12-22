//! Diagnostic: cost of each sysinfo refresh used by the monitor on this machine.
//! `cargo run --release -p forge-core --example monitor_cost`
use std::time::{Duration, Instant};
use sysinfo::{Disks, Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

fn time(label: &str, n: u32, mut f: impl FnMut()) {
    let mut v: Vec<Duration> = (0..n).map(|_| { let t = Instant::now(); f(); t.elapsed() }).collect();
    v.sort();
    println!("{label:<52} median {:>9.3?}  max {:>9.3?}", v[v.len() / 2], v[v.len() - 1]);
}

fn main() {
    let mut sys = System::new().unwrap();
    let mut disks = Disks::new_with_refreshed_list().unwrap();
    let mut nets = Networks::new_with_refreshed_list().unwrap();
    let me = Pid::from_u32(std::process::id());
    println!("{} processes, {} disks, {} interfaces", { sys.refresh_processes(ProcessesToUpdate::All, true); sys.processes().len() }, disks.len(), nets.len());
    time("refresh_cpu_usage", 20, || sys.refresh_cpu_usage());
    time("refresh_memory", 20, || sys.refresh_memory());
    time("networks.refresh", 20, || nets.refresh(true));
    time("disks.refresh (re-list)", 10, || disks.refresh(true));
    time("process refresh: self only", 20, || { sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[me]), false, ProcessRefreshKind::nothing().with_cpu().with_memory()); });
    time("process refresh: all, cpu+mem, exe=Never", 10, || { sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cpu().with_memory().with_exe(UpdateKind::Never)); });
    time("forge proc_net_dev fast path", 20, || { std::hint::black_box(forge_core::monitor::proc_net_dev()); });
    time("load_average", 20, || { let _ = System::load_average(); });
}
