enum Entry { Ready } // @def example_entry=Entry

fn main() {
    use edge_inline_module_name_leak::Mode::*;
    let _ = (Entry::Ready, Parallel); // @goto example_entry=Entry @ref example_entry
}
