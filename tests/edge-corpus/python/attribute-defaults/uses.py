from models import Always, OnlyInstance, Plain

plain = Plain("provided")
plain.normalized # @goto normalized_write
Plain.normalized # @goto normalized_default
always = Always()
always.count # @goto count_write
Always.count # @goto count_default
only = OnlyInstance()
only.size # @goto size_write
