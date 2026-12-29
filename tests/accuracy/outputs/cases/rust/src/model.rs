pub struct Record { pub value: i32 }

impl Record {
    pub fn read(&self) -> i32 { self.value }
}
