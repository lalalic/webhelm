use serde_json::Value;
use std::{
    future::Future,
    pin::Pin,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

pub type HelperFuture = Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'static>>;

/// Core supplies the session-owned semantic capabilities. This is not a raw
/// CDP interface. Wire values, including $wh tags, are passed unchanged.
pub trait HelperBroker: Send + Sync + 'static {
    fn call(&self, name: String, args: Vec<Value>) -> HelperFuture;
    /// Must be immediate and nonblocking; use cached Core-owned metadata.
    fn synchronous(&self, name: &str, args: &[Value]) -> Result<Value, String>;
}

pub(super) fn is_effect(name: &str) -> bool {
    !matches!(
        name,
        "wait"
            | "sleep"
            | "page_info"
            | "wait_for_load"
            | "wait_for_element"
            | "current_tab"
            | "workspace_status"
            | "workspace_capacity"
            | "workspace_list"
            | "list_tabs"
            | "current_url"
            | "title"
    )
}

// An already-dispatched Core effect may outlive the worker. The lease owner
// must inspect pending_effects before allowing another Session to use its tab.
pub(super) struct EffectGuard(Option<Arc<AtomicUsize>>);
impl EffectGuard {
    pub fn new(count: Arc<AtomicUsize>, name: &str) -> Self {
        if is_effect(name) {
            count.fetch_add(1, Ordering::AcqRel);
            Self(Some(count))
        } else {
            Self(None)
        }
    }
}
impl Drop for EffectGuard {
    fn drop(&mut self) {
        if let Some(count) = &self.0 {
            count.fetch_sub(1, Ordering::AcqRel);
        }
    }
}
