class Billing::Invoice # @def invoice=Invoice
  TAX = 2 # @def tax=TAX

  def self.open = [] # @def open_invoices=open
  def lines = Billing::Line.new(self) # @goto line=Line
end
