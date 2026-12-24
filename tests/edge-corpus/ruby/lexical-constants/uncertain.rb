FALLBACK = 1 # @def fallback=FALLBACK @coverage fallback complete @rename fallback safe
class ExternalChild < LibraryParent
  FALLBACK # @goto fallback @ref fallback @not-ref inside
  ::FALLBACK # @goto fallback @ref fallback
end
class IndexedParent
  FALLBACK = 2 # @def inside=FALLBACK
end
class IndexedChild < IndexedParent
  FALLBACK # @goto inside @ref inside @not-ref fallback
end

CONFLICT = 0 # @def conflict=CONFLICT @coverage conflict partial @rename conflict unsafe
module Choice
  CONFLICT = 1 # @def alternative=CONFLICT @coverage alternative partial @rename alternative unsafe
end
class Choice; end
class MixedChild
  include Choice
  CONFLICT # @goto not_found=CONFLICT @not-ref conflict @not-ref alternative
end
ONLY = 1 # @def only=ONLY
class Computed < (condition ? IndexedParent : Object)
  CONFLICT # @goto not_found=CONFLICT @not-ref conflict
  ONLY # @goto only @ref only
end
class DynamicMixin
  include some_method
  CONFLICT # @goto not_found=CONFLICT @not-ref conflict
  ONLY # @goto only @ref only
end

class MixedKind; end # @def mixed_kind=MixedKind @coverage mixed_kind partial @rename mixed_kind unsafe
module MixedKind; end
MixedKind # @goto not_found=MixedKind @not-ref mixed_kind

class Ambiguous; end # @def ambiguous=Ambiguous @coverage ambiguous partial @rename ambiguous unsafe

class Dynamic; end # @def dynamic=Dynamic @coverage dynamic partial @rename dynamic unsafe
Object.const_get(:Dynamic) # @goto not_found=:Dynamic @not-ref dynamic
class Delayed; end # @def delayed=Delayed @coverage delayed partial @rename delayed unsafe
autoload :Delayed, 'delayed' # @goto not_found=:Delayed @not-ref delayed
class Missing; end # @def missing=Missing @coverage missing partial @rename missing unsafe
Object.const_missing(:Missing) # @goto not_found=:Missing @not-ref missing
class Deferred; end # @def deferred=Deferred @coverage deferred partial @rename deferred unsafe
autoload "Deferred", "some_file" # @goto not_found=Deferred @not-ref deferred
module DynamicOuter # @def outer=DynamicOuter @coverage outer partial @rename outer unsafe
  class NestedName; end # @def nested=NestedName @coverage nested partial @rename nested unsafe
end
Object.const_get("DynamicOuter::NestedName") # @not-ref outer @not-ref nested
UNSTABLE = 1 # @def unstable=UNSTABLE @coverage unstable partial @rename unstable unsafe
module UNSTABLE; end

module Forward
  module Later::Branch
    ITEM = 1 # @def late_item=ITEM
  end
end
module Later
  module Branch
    ITEM = 2 # @def global_item=ITEM
  end
end
Forward::Later::Branch::ITEM # @goto late_item @ref late_item @not-ref global_item
Later::Branch::ITEM # @goto global_item @ref global_item @not-ref late_item
