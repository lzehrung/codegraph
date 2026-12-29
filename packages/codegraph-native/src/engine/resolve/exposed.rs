//! Which types of the project a package gets to see. JSON, a database or a page finds the properties of such a type by
//! their names, and nothing in the code says so.
//!
//! Each file says what it shows and how its types hang together. Only the whole project knows what follows from that.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::engine::facts::UseId;
use crate::engine::tables::{FileId, ThingKey};

/// What one file says about it.
#[derive(Debug, Default)]
pub(crate) struct Exposed {
    /// The types that the file shows to a package, each with the first place.
    pub shown: Box<[(ThingKey, UseId)]>,
    /// Two types of which the first one leads to the second one.
    pub links: Box<[(Link, ThingKey, ThingKey)]>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Link {
    /// Whoever has a value of the first type gets one of the second.
    Holds,
    /// The first type extends the second one, or has what it asks for.
    Extends,
    /// A method of the first type, an interface, takes the second one or gives it back.
    Asks,
}

/// By type, the place that shows it to a package.
pub(crate) type Seen = HashMap<ThingKey, (FileId, UseId)>;

/// Follows the links of all files. A type that some place shows by itself has that place.
pub(crate) fn follow<'a>(files: impl Iterator<Item = (FileId, &'a Exposed)>) -> Seen {
    let [mut above, mut below, mut held, mut asked] = [const { None::<()> }; 4].map(|_| HashMap::new());
    let mut open = VecDeque::new();
    for (file, Exposed { shown, links }) in files {
        open.extend(shown.iter().map(|(ty, at)| (*ty, true, (file, *at))));
        for (link, one, other) in links {
            let add = |to: &mut HashMap<_, Vec<_>>, from, of| to.entry(from).or_default().push(of);
            match link {
                Link::Holds => add(&mut held, *one, *other),
                Link::Asks => add(&mut asked, *one, *other),
                Link::Extends => {
                    add(&mut above, *one, *other);
                    add(&mut below, *other, *one);
                }
            }
        }
    }
    let (mut seen, mut done) = (Seen::new(), HashSet::new());
    while let Some((ty, is_whole, at)) = open.pop_front() {
        if done.contains(&(ty, true)) || !done.insert((ty, is_whole)) {
            continue;
        }
        seen.entry(ty).or_insert(at);
        let mut lead = |to: &HashMap<_, Vec<_>>, is_whole| {
            open.extend(to.get(&ty).into_iter().flatten().map(|other| (*other, is_whole, at)));
        };
        lead(&held, true);
        // The value also has the properties of the types above, which says nothing about other types below those.
        lead(&above, false);
        if is_whole {
            // It can be one of a type below.
            lead(&below, true);
        }
        if !below.contains_key(&ty) {
            // Nobody in the project has what the interface asks for, so the package makes it and runs its methods.
            lead(&asked, true);
        }
    }
    seen
}
