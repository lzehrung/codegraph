pub fn ping() -> i32 { 1 } // @def model_ping=ping
#[cfg(test)]
mod tests {
    use crate::model;
    fn ping() {
        model::ping(); // @goto model_ping=ping @ref model_ping
    }
}
