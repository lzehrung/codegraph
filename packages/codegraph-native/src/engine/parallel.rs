//! Runs one function over many files.

use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

/// Lowering follows the nesting of the source, so a worker gets room for the deepest nesting that is accepted. The
/// caller's own stack may be much smaller.
const STACK_BYTES: usize = 16 * 1024 * 1024;

/// Below this many files per worker, starting another thread costs more than it saves.
const FILES_PER_WORKER: usize = 4;

/// How many threads a task over `files` files deserves.
pub(crate) fn threads_for(files: usize, limit: usize) -> usize {
    let available = thread::available_parallelism().map_or(1, NonZeroUsize::get);
    let limit = if limit == 0 { available.min(12) } else { limit };
    files.div_ceil(FILES_PER_WORKER).clamp(1, limit)
}

/// `work` of every item, in order. Workers take the next free item, so one large file does not hold up a whole batch.
pub(crate) fn map<T: Sync, R: Send>(items: &[T], threads: usize, work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let take = || {
        let index = next.fetch_add(1, Ordering::Relaxed);
        Some((index, work(items.get(index)?)))
    };
    let run = || std::iter::from_fn(take).collect::<Vec<_>>();
    #[cfg(test)]
    let run = super::work::in_worker(super::facts::testing::in_worker(run));
    let run = &run;
    let mut results = thread::scope(|scope| {
        let spawn = |_| thread::Builder::new().stack_size(STACK_BYTES).spawn_scoped(scope, run).ok();
        let workers: Vec<_> = (0..threads.max(1)).filter_map(spawn).collect();
        assert!(!workers.is_empty(), "no thread could be started");
        let mut results = Vec::with_capacity(items.len());
        for worker in workers {
            match worker.join() {
                Ok(done) => results.extend(done),
                Err(panic) => std::panic::resume_unwind(panic),
            }
        }
        results
    });
    results.sort_unstable_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}
