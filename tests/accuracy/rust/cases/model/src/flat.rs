pub mod /*#leaf*/child;

#[derive(Debug, Clone, Copy)]
pub struct /*#record*/Record { pub /*#field*/amount: i32 }
pub struct /*#pair*/Pair(pub i32);
pub enum /*#choice*/Choice { /*#variant*/Full(Record), Empty }
impl Record {
    pub fn /*#make*/make(amount: i32) -> Self { Self { /*@field*/amount: amount } }
}
