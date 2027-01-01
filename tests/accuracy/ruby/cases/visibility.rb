class Account
  attr_accessor :owner # @def owner
  attr_writer :limit # @def limit
  attr_reader "currency" # @def currency
  def shown = currency # @goto currency

  def self.secret = 1 # @def secret
  private_class_method :secret # @goto secret

  def balance = 0 # @def balance
  alias total balance # @def account_total=total @goto balance
  alias_method :sum, :balance # @def sum @goto balance

  def reset
    self.owner = nil # @goto owner
    self.limit = 0 # @goto limit
    owner # @goto owner
    total + sum # @goto account_total=total @goto sum
  end

  def hidden = 1 # @def hidden
  private :hidden # @goto hidden

  private

  def owner_name = owner.to_s # @goto owner
end
