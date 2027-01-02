class Plan
  def title # @def plan_title=title
    "one"
  end

  def heading
    title # @goto plan_title @ref plan_title
  end
end

class Decoy
  def title # @def decoy_title=title
    "two"
  end
end
