class Settings
  define_method(:theme) { helper } # @def theme @goto helper

  %w[width height].each do |side|
    define_method(side) { 1 }
  end

  def helper = 1 # @def helper

  def method_missing(name, *rest) = name.start_with?("x_") ? 1 : super
  def respond_to_missing?(name, *) = name.start_with?("x_")

  def read
    theme # @goto theme
    send(:helper) # @goto helper
    respond_to?(:theme) # @goto theme
    x_anything # @goto not_found=x_anything
    { theme: 1 }
  end
end
