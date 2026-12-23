from guard41_repo import Repo
def run(r: Repo): # @goto annotation_binds_as_param @known-gap wrong_annotation_binds_as_param observed=site
    return r.save()

def another(r: Repo): # @ref annotation_binds_as_param @known-gap missing_annotation_binds_as_param_ref observed=none
    return r
