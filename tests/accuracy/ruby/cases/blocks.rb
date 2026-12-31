def shout(text) = text.upcase # @def shout

class Basket
  def total(prices)
    sum = 0 # @def basket_sum=sum
    prices.each { |price| sum += price } # @ref basket_sum @def block_price=price
    prices.each { |sum| shout(sum) } # @def shadow=sum @goto shout
    prices.each { |price; sum| sum = price } # @def other_price=price
    prices.map { it + sum } # @ref basket_sum
    sum # @ref basket_sum @not-ref shadow
  end

  def share(prices)
    prices.each { note } # @goto note
    instance_eval { note }
  end

  def note = nil # @def note

  def configure(&block) = instance_exec(&block)
end

Basket.new.configure { note } # @goto note
