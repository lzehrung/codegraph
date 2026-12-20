from contextlib import nullcontext


def wrap(f):
    return lambda: (f(), "wrapped")


class CompoundSuite:
    def run(self, flag):
        if flag:
            def nested():  # @def conditionalDef=nested
                return 1

            return nested()  # @goto conditionalDef @known-gap method_compound_suite_def observed=not_found
        return 0


def factory_import():
    def helper():  # @def originalImport=helper
        return 1

    helper = wrap(helper)
    from closure_fallback import helper

    return helper()  # @goto importedHelper @known-gap closure_local_import_rebinding observed=originalImport


global_helper = None


def factory_global():
    global global_helper

    # @def originalGlobal=global_helper @coverage originalGlobal partial @known-gap def_global_rebinding_coverage observed=complete
    def global_helper():
        return 1

    global_helper = wrap(global_helper)

    def reader():
        return global_helper()

    return reader


def enclosing():
    outer_helper = None

    def factory():
        nonlocal outer_helper

        # @def originalNonlocal=outer_helper @coverage originalNonlocal partial @known-gap def_nonlocal_rebinding_coverage observed=complete
        def outer_helper():
            return 1

        outer_helper = wrap(outer_helper)

        def reader():
            return outer_helper()

        return reader

    return factory


class DeletionAndRedefinition:
    def run(self):
        # @def originalDeleted=target @coverage originalDeleted partial @known-gap closure_del_redefinition_coverage observed=complete
        def target():
            return 1

        def reader():
            return target()  # @ref originalDeleted @known-gap method_del_redefinition_reference observed=none

        first = reader()
        with nullcontext():
            del target

            def target():
                return 2

            return first, reader()
