class Parcel # @def parcel_first=Parcel
  attr_reader :weight # @def parcel_weight=weight

  def initialize(weight)
    @weight = weight # @def weight_variable=@weight
  end

  def heavy? # @def heavy=heavy?
    weight > threshold # @goto parcel_weight=weight @goto threshold
  end
end
