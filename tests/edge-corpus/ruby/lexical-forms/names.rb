LIMIT = 1 # @def top_limit=LIMIT
Point = Struct.new(:y) # @def top_point=Point
SECRET = 1 # @def top_secret=SECRET
class Failure < StandardError; end # @def top_failure=Failure
module Tools
  LABEL = 1 # @def top_label=LABEL
end

module Area
  LIMIT = 2 # @def area_limit=LIMIT
  Point = Struct.new(:x) # @def area_point=Point
  SECRET = 2 # @def area_secret=SECRET
  private_constant :SECRET
  class Failure < StandardError; end # @def area_failure=Failure
  module Tools; end # @def area_tools=Tools
end
