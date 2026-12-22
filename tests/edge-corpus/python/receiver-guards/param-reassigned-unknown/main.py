from guard37_repo import A
def make_other(): return None
def run(p: A):
    p = make_other()
    # Python type annotations are not enforced at runtime; after `p = make_other()`, `p`'s type is unproven (`not_found`), never `A.save`.
    return p.save() # @goto not_found=save
