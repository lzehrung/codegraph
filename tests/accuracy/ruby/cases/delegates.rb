require "active_support"
require "active_support/core_ext/module/delegation"
require "forwardable"

class Wallet
  def tier = "gold" # @def wallet_tier=tier
  def owner = "Ann" # @def wallet_owner=owner
  def plan = "year" # @def wallet_plan=plan
end

class Member
  delegate :tier, to: :wallet, prefix: true # @def member_tier=tier
  delegate :owner, to: :wallet # @def member_owner=owner

  def wallet = Wallet.new # @def member_wallet=wallet
  def shown = [wallet_tier, owner] # @goto member_tier=wallet_tier @goto member_owner=owner
end

class Guest
  extend Forwardable
  def_delegators :wallet, :plan # @def guest_plan=plan

  def wallet = Wallet.new
  def shown = plan # @goto guest_plan=plan
end

Member.new.wallet_tier # @goto member_tier=wallet_tier
Guest.new.plan # @goto guest_plan=plan
Wallet.new.owner # @goto wallet_owner=owner
