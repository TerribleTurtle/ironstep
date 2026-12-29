use std::sync::Mutex;

/// Thread-safe handle table mapping non-zero `u32` handles to boxed slot state.
pub struct SlotRegistry<T> {
    slots: Mutex<Vec<Option<Box<T>>>>,
}

impl<T> SlotRegistry<T> {
    pub const fn new() -> Self {
        Self {
            slots: Mutex::new(Vec::new()),
        }
    }

    pub fn create(&self, value: T) -> u32 {
        let Ok(mut table) = self.slots.lock() else {
            return 0;
        };
        for (idx, entry) in table.iter_mut().enumerate() {
            if entry.is_none() {
                *entry = Some(Box::new(value));
                return (idx + 1) as u32;
            }
        }
        table.push(Some(Box::new(value)));
        table.len() as u32
    }

    pub fn destroy(&self, handle: u32) -> bool {
        if handle == 0 {
            return false;
        }
        let Ok(mut table) = self.slots.lock() else {
            return false;
        };
        match table.get_mut((handle - 1) as usize) {
            Some(entry) if entry.is_some() => {
                *entry = None;
                true
            }
            _ => false,
        }
    }

    pub fn with<R>(&self, handle: u32, f: impl FnOnce(&mut T) -> R) -> Option<R> {
        if handle == 0 {
            return None;
        }
        let mut table = self.slots.lock().ok()?;
        let slot = table.get_mut((handle - 1) as usize)?.as_deref_mut()?;
        Some(f(slot))
    }
}

impl<T> Default for SlotRegistry<T> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocates_reuses_and_guards_invalid_handles() {
        let reg: SlotRegistry<i32> = SlotRegistry::new();
        assert!(!reg.destroy(0));
        assert!(!reg.destroy(99));
        assert_eq!(reg.with(0, |v| *v), None);
        assert_eq!(reg.with(1, |v| *v), None);

        let h1 = reg.create(10);
        let h2 = reg.create(20);
        assert_eq!(h1, 1);
        assert_eq!(h2, 2);

        assert_eq!(
            reg.with(h1, |v| {
                *v += 5;
                *v
            }),
            Some(15)
        );
        assert_eq!(reg.with(h2, |v| *v), Some(20));

        assert!(reg.destroy(h1));
        assert!(!reg.destroy(h1));
        assert_eq!(reg.with(h1, |v| *v), None);

        // Next allocation reuses freed slot 1
        let h3 = reg.create(30);
        assert_eq!(h3, 1);
        assert_eq!(reg.with(h3, |v| *v), Some(30));
        assert_eq!(reg.with(h2, |v| *v), Some(20));

        assert!(reg.destroy(h2));
        assert!(reg.destroy(h3));
    }
}
