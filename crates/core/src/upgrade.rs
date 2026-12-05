//! Runtime upgrade admission barrier. Scheduler claims, their callbacks and
//! client requests share one gate. No database or browser operation can
//! cross a prepared cutover. A lost installer releases the gate on expiry.
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug)]
enum Phase {
    Open,
    Checking,
    Prepared(Instant),
    Activation,
    Maintenance,
    Committed,
}
struct State {
    phase: Phase,
    active: usize,
}
pub struct UpgradeGate {
    state: Mutex<State>,
    ttl: Duration,
}
pub struct Admission(Arc<UpgradeGate>);
// Promote the sole admitted control operation to an exclusive maintenance
// fence. Dropping the guard always restores admission, including on error.
pub struct Maintenance(Arc<UpgradeGate>);
impl Drop for Maintenance {
    fn drop(&mut self) {
        let mut s = self.0.state.lock().unwrap();
        assert!(matches!(s.phase, Phase::Maintenance));
        s.phase = Phase::Open;
    }
}
impl Admission {
    pub fn exclusive(&self) -> Result<Maintenance, String> {
        let mut s = self.0.state.lock().unwrap();
        if !matches!(s.phase, Phase::Open) || s.active != 1 {
            return Err("Runtime busy; retry management operation".into());
        }
        s.phase = Phase::Maintenance;
        Ok(Maintenance(self.0.clone()))
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().active -= 1;
    }
}
impl UpgradeGate {
    pub fn new(ttl: Duration) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                phase: Phase::Open,
                active: 0,
            }),
            ttl,
        })
    }
    fn expire(s: &mut State) {
        if matches!(s.phase,Phase::Prepared(deadline) if Instant::now()>=deadline) {
            s.phase = Phase::Open;
        }
    }
    pub fn enter(self: &Arc<Self>) -> Result<Admission, String> {
        let mut s = self.state.lock().unwrap();
        Self::expire(&mut s);
        if !matches!(s.phase, Phase::Open) {
            return Err("WebHelm Runtime upgrade in progress; retry request".into());
        }
        s.active += 1;
        Ok(Admission(self.clone()))
    }
    pub fn begin(&self) -> Result<(), &'static str> {
        let mut s = self.state.lock().unwrap();
        Self::expire(&mut s);
        if !matches!(s.phase, Phase::Open) {
            return Err("already_preparing");
        }
        if s.active != 0 {
            return Err("daemon_busy");
        }
        s.phase = Phase::Checking;
        Ok(())
    }
    pub fn finish(&self, ready: bool) {
        let mut s = self.state.lock().unwrap();
        assert!(matches!(s.phase, Phase::Checking));
        s.phase = if ready {
            Phase::Prepared(Instant::now() + self.ttl)
        } else {
            Phase::Open
        };
    }
    pub fn hold_activation(&self) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        if !matches!(s.phase, Phase::Open) || s.active != 0 {
            return Err("Cannot hold activation".into());
        }
        s.phase = Phase::Activation;
        Ok(())
    }
    pub fn release(&self) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        Self::expire(&mut s);
        match s.phase {
            Phase::Open | Phase::Prepared(_) | Phase::Activation => {
                s.phase = Phase::Open;
                Ok(())
            }
            _ => Err("Runtime upgrade check or commit in progress".into()),
        }
    }
    pub fn commit(&self) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        Self::expire(&mut s);
        if !matches!(s.phase, Phase::Prepared(_)) {
            return Err("Runtime upgrade has not been prepared".into());
        }
        s.phase = Phase::Committed;
        Ok(())
    }
    pub fn paused(&self) -> bool {
        let mut s = self.state.lock().unwrap();
        Self::expire(&mut s);
        !matches!(s.phase, Phase::Open)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn admission_excludes_prepare_and_commit_is_irreversible() {
        let gate = UpgradeGate::new(Duration::from_secs(1));
        let admission = gate.enter().unwrap();
        assert_eq!(gate.begin(), Err("daemon_busy"));
        drop(admission);
        gate.begin().unwrap();
        assert!(gate.enter().is_err());
        assert!(gate.release().is_err());
        gate.finish(false);
        let admission = gate.enter().unwrap();
        drop(admission);
        gate.begin().unwrap();
        gate.finish(true);
        assert!(gate.paused());
        assert!(gate.enter().is_err());
        gate.release().unwrap();
        gate.begin().unwrap();
        gate.finish(true);
        gate.commit().unwrap();
        assert!(gate.release().is_err());
        assert!(gate.enter().is_err());
    }
    #[test]
    fn exclusive_maintenance_fences_all_other_work() {
        let gate = UpgradeGate::new(Duration::from_secs(1));
        let a = gate.enter().unwrap();
        let b = gate.enter().unwrap();
        assert!(a.exclusive().is_err());
        drop(b);
        let exclusive = a.exclusive().unwrap();
        assert!(gate.enter().is_err());
        assert!(gate.release().is_err());
        assert!(gate.begin().is_err());
        drop(exclusive);
        drop(a);
        assert!(gate.enter().is_ok());
    }
    #[test]
    fn activation_hold_cannot_expire() {
        let gate = UpgradeGate::new(Duration::ZERO);
        gate.hold_activation().unwrap();
        assert!(gate.paused());
        assert!(gate.enter().is_err());
        gate.release().unwrap();
        assert!(gate.enter().is_ok());
    }
    #[test]
    fn abandoned_prepare_expires() {
        let gate = UpgradeGate::new(Duration::ZERO);
        gate.begin().unwrap();
        gate.finish(true);
        assert!(!gate.paused());
        assert!(gate.commit().is_err());
        assert!(gate.enter().is_ok());
    }
}
