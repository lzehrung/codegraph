//! Declaration marks that only SQL reads. Most say what a statement makes.
/// A thing that needs no mark of its own, such as a column.
pub(crate) const NONE: super::Mark = super::Mark(0);

own_flags! {
    TABLE = 0 => table,
    VIEW = 1 => view,
    INDEX = 2 => index,
    /// The file writes its schema, and it is the usual one of PostgreSQL: `public.a`. So `dbo.a` is something else.
    PUBLIC = 3 => public,
    TYPE = 4 => of_type,
    /// Says in lower case what another declaration is called between quotes. Only SQLite finds it like that. No text
    /// declares this.
    CASED = 5 => cased,
    CONSTRAINT = 6 => constraint,
    TRIGGER = 7 => trigger,
    /// Every column of it is known: nothing of it comes from a query or another table.
    WHOLE = 8 => whole,
    /// Made only if nothing has the name: `IF NOT EXISTS`.
    SOFT = 9 => soft,
    /// Nothing has the name any more when the file has run. No text declares this.
    GONE = 10 => gone,
    /// A text that nobody reads can have changed what has the name. No text declares this either.
    DOUBTED = 11 => doubted,
    /// A view passes this column on from what stands behind its `FROM`. No text declares it again.
    PASSED = 12 => passed,
    /// `OR REPLACE`: if something has the name, it goes on with this text.
    REPLACING = 13 => replacing,
    /// It replaces another declaration of its own file.
    CONTINUES = 14 => continues,
    /// A column in a statement that makes no table if there is one.
    REPEATED = 15 => repeated,
}
