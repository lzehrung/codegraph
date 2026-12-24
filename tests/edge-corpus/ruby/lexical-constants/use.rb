module App
  module Cmd
    class Child < Base # @goto app_base @ref app_base @not-ref global_base @not-ref sibling_base @not-ref inner_base
      include Features # @goto features @ref features
      class Base; end # @def inner_base=Base
      def run
        super # @goto app_run=super
        self.report # @goto app_report @ref app_report @not-ref global_report
        compute
        Base # @goto inner_base @ref inner_base @not-ref app_base
        INHERITED # @goto inherited @ref inherited @not-ref global_inherited
        MIXED # @goto mixed @ref mixed
        Features::MIXED # @goto features @ref mixed
        OVERRIDE # @goto override @ref override @not-ref top_override
      end
      class << self
        LIMIT # @goto app_limit @ref app_limit @not-ref global_limit @not-ref sibling_limit
      end
      Class.new do
        LIMIT # @goto app_limit @ref app_limit @not-ref global_limit
      end
      instance_eval do
        LIMIT # @goto app_limit @ref app_limit @not-ref global_limit
      end
    end
  end
end

module App::Cmd
  class Compact < Base # @goto global_base @ref global_base @not-ref app_base @not-ref sibling_base
    def run
      super # @goto global_run=super
      self.report # @ref global_report @not-ref app_report
      LIMIT # @goto global_limit @ref global_limit @not-ref app_limit
      OVERRIDE # @goto top_override @ref top_override @not-ref override
    end
  end
end

class Ambiguous; end # @ref ambiguous

class << target
  APPROXIMATE # @goto not_found=APPROXIMATE @not-ref approximate
end

class Bin < Storage
  include InheritedMix # @goto included @ref included
  MIXED_VALUE # @goto included_value @ref included_value @not-ref decoy_value
  module Shelf::Contents
    LABEL = 1 # @def label=LABEL
  end
  Shelf::Contents::LABEL # @goto label @ref label
end
Storage::Shelf::Contents::LABEL # @goto label @ref label
Shelf::Contents::LABEL # @goto not_found=LABEL @not-ref label

module Forward
  module Forward::Later
  end
end
