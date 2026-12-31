module Printable
  UNIT = "page" # @def printable_unit=UNIT

  def print_out # @def print_out
    header + UNIT # @goto loud_header=header @goto report_header=header @goto printable_unit=UNIT
  end
end

module Countable
  def count_all = total # @def count_all @goto total
end

module Loud
  def header = super.upcase # @def loud_header=header
end

class Report
  include Printable
  extend Countable
  prepend Loud

  def self.total = 3 # @def total
  def header = "report" # @def plain_header=header
  def text = header # @goto loud_header=header @not-ref plain_header
  def unit = UNIT # @goto printable_unit=UNIT
end

module Archived
  def header = "archive" # @def report_header=header
end

class Archive
  include Printable
  include Archived
end

Report.count_all # @goto count_all
