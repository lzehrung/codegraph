module Billing # @def billing=Billing
  class Line # @def line=Line
    def initialize(invoice)
      @invoice = invoice
    end

    def tax = Invoice::TAX # @goto invoice=Invoice @goto tax=TAX
  end
end
