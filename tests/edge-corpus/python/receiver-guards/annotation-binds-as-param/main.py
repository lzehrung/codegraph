from guard41_repo import Repo
def run(r: Repo): # @goto annotation_binds_as_param
    return r.save()

def another(r: Repo): # @ref annotation_binds_as_param
    return r
