class Parcel # @def parcel_first=Parcel
  attr_reader :weight # @def parcel_weight=weight

  def initialize(weight)
    @weight = weight # @def weight_variable=@weight
  end

  def heavy? # @def heavy=heavy?
    weight > threshold # @goto parcel_weight=weight @goto threshold
  end
end

class Stamp
  def label = "first" # @def dead_label=label
  def label = "second" # @def live_label=label
  def tag = label # @goto live_label=label @not-ref dead_label
end
