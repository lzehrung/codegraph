require_relative "offense"
module A
  class Use
    def go
      A::Cop::Offense.make # @goto offense_make @known-gap missing_offense_qualified_static observed=not_found
      Cop::Offense.new # @goto offense_Offense
      o = Cop::Offense.new
      o.msg # @goto offense_msg @known-gap missing_offense_constructed_local observed=not_found
      ::A::Cop::Offense # @goto offense_Offense
    end
  end
end
module Noise
  class Offense # @def decoy_offense_type=Offense
    def msg; end # @def decoy_offense_msg=msg
    def self.make; end # @def decoy_offense_make=make
  end
end
