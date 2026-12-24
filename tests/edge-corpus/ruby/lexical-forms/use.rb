module Area
  class Reader
    def call(size = LIMIT) # @goto area_limit @ref area_limit @not-ref top_limit
      "size #{LIMIT}" # @goto area_limit @ref area_limit @not-ref top_limit
      Point.new(SECRET) # @goto area_point @goto area_secret @ref area_point @ref area_secret @not-ref top_point @not-ref top_secret
    rescue Failure # @goto area_failure @ref area_failure @not-ref top_failure
      nil
    end
    # `Area::Tools` hides the top-level module, although it has no such constant.
    Tools::LABEL # @goto area_tools @goto not_found=LABEL @ref area_tools @not-ref top_label
  end
end
LIMIT # @goto top_limit @ref top_limit @not-ref area_limit
Tools::LABEL # @goto top_label @ref top_label @not-ref area_tools
