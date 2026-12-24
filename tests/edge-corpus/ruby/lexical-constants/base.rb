class Base # @def global_base=Base
  def run; end # @def global_run=run
  def report; end # @def global_report=report
end
LIMIT = 0 # @def global_limit=LIMIT
INHERITED = 0 # @def global_inherited=INHERITED

module App
  LIMIT = 1 # @def app_limit=LIMIT @coverage app_limit complete @rename app_limit safe
  module Features # @def features=Features
    MIXED = 3 # @def mixed=MIXED
  end
  class Base < Object # @def app_base=Base @coverage app_base complete
    INHERITED = 2 # @def inherited=INHERITED
    def run; end # @def app_run=run
    def report; end # @def app_report=report
    def compute; end # @def bare_inherited=compute @coverage bare_inherited partial @rename bare_inherited unsafe
  end
  module Sibling
    class Base; end # @def sibling_base=Base
    LIMIT = 5 # @def sibling_limit=LIMIT
  end
end

App::OVERRIDE = 1 # @def override=OVERRIDE
OVERRIDE = 2 # @def top_override=OVERRIDE
APPROXIMATE = 1 # @def approximate=APPROXIMATE @coverage approximate partial @rename approximate unsafe

module InheritedMix
  MIXED_VALUE = 0 # @def decoy_value=MIXED_VALUE
end
module Shelf
  module Contents; end
end
class Storage
  module InheritedMix # @def included=InheritedMix
    MIXED_VALUE = 1 # @def included_value=MIXED_VALUE
  end
  module Shelf
    module Contents; end
  end
end
