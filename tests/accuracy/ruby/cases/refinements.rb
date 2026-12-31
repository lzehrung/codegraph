module Shouting
  refine String do
    def shout! = "#{upcase}!" # @def refined_shout=shout!
  end
end

using Shouting
"hello".shout!
