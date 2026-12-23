module Noise
  class Other
    def save(x); -x; end # @def decoy_save=save
    def self.make; -1; end # @def decoy_make=make
  end
end
