require "active_support"
require "active_support/core_ext/module/delegation"
require "forwardable"

class Account
  def tier = "gold" # @def account_tier=tier
  def owner = "Ann" # @def account_owner=owner
  def plan = "year" # @def account_plan=plan
end

class Member
  extend Forwardable
  delegate :tier, to: :account, prefix: true # @def member_tier=tier
  delegate :owner, to: :account # @def member_owner=owner
  def_delegators :account, :plan # @def member_plan=plan

  def account = Account.new # @def member_account=account
  def shown = [account_tier, owner, plan] # @goto member_tier=account_tier @goto member_owner=owner @goto member_plan=plan
end

Member.new.account_tier # @goto member_tier=account_tier
Account.new.owner # @goto account_owner=owner
