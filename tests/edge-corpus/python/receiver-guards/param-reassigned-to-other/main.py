from guard36_repo import A, B
def run(p: A):
    p = B()
    return p.save() # @goto param_reassigned_to_other
