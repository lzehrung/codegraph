class Ticket
  def initialize(price:, seat: nil) # @def price @def seat
    @price = price # @goto price
    @seat = seat
  end

  def self.sell(price:) # @def sell_price=price
    new(price:, seat: 1) # @goto sell_price=price @goto seat
  end
end

Ticket.new(price: 1, seat: 2) # @goto price @goto seat
Ticket.sell(price: 3) # @goto sell_price=price
puts({ price: 1 }) # @goto not_found=price

class Counter
  def tally(count:) # @def tally_count=count
    count # @goto tally_count=count
  end

  def add(other, count:) = other.tally(count:) # @def add_count=count @goto add_count=count

  def double(count) = tally(count:) # @def double_count=count @goto double_count=count
end
